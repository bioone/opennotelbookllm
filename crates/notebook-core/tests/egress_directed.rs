//! T02-D. Three outbound paths never read the egress policy itself: listing a
//! service's models, testing that connection, and opening a page the user named.
//! None of them carries the user's material, so the policy has nothing to
//! decide about them — but "the policy covers five channels" is exactly the
//! sentence that makes a reader assume the next call site is covered too. So the
//! exemption has to be a typed, asserted statement instead of a comment.
//!
//! This file asserts two things:
//!   * the classification: what each class would send, and which rule decides it;
//!   * the wire: a counting service stands in for a remote destination, and what
//!     arrives there is the address and the credential and nothing else, while
//!     the same destination refuses every content channel.
//!
//! What this file cannot count: the fetch itself. The fetcher only accepts
//! public destinations, so a counting service on this machine can never be its
//! destination. The fetch assertions below are therefore a private destination
//! that provably gets no request plus a difference in the error a caller sees,
//! not a counter that a named public page reached.
use axum::{
    Router,
    extract::Request as ExtractRequest,
    http::{Request, StatusCode},
    routing::{get, post},
};
use http_body_util::BodyExt;
use open_notebook_core::{AppState, api, egress, providers, store};
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tower::ServiceExt;

const KEY: &str = "egress-directed-fixture-key-0123456789";

fn database() -> rusqlite::Connection {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    store::initialize(&db).unwrap();
    db
}

#[test]
fn every_departure_declares_what_it_sends_and_whether_the_policy_decides_it() {
    // The five content channels are what the policy is about: the remote service
    // would read the user's own material, and the subject says which.
    let mut subjects = Vec::<&str>::new();
    for channel in egress::Channel::ALL {
        let departure = egress::Egress::Content(channel);
        assert!(departure.is_policy_gated(), "{channel:?}");
        let egress::Payload::Material(subject) = departure.payload() else {
            panic!("{channel:?} must declare material, not an address");
        };
        assert!(!subject.is_empty(), "{channel:?}");
        subjects.push(subject);
    }
    subjects.sort_unstable();
    subjects.dedup();
    assert_eq!(
        subjects.len(),
        egress::Channel::ALL.len(),
        "each channel must name a distinct thing it protects"
    );

    // The directed classes are not the policy's business, and each one says what
    // actually leaves instead.
    assert_eq!(egress::Directed::ALL.len(), 3);
    for directed in egress::Directed::ALL {
        assert!(!egress::Egress::Directed(directed).is_policy_gated(), "{directed:?}");
        assert!(!directed.reason().is_empty(), "{directed:?}");
    }
    assert_eq!(
        egress::Directed::Probe.payload(),
        egress::Payload::AddressAndCredential
    );
    assert_eq!(
        egress::Directed::UserNamedFetch.payload(),
        egress::Payload::Address
    );
    assert_eq!(
        egress::Directed::AppChosenFetch.payload(),
        egress::Payload::Address
    );
    // The sentence a probe gives has to name the credential, because that is the
    // one sensitive thing in it, and it has to deny carrying material.
    assert!(egress::Directed::Probe.reason().contains("凭据"));
    assert!(egress::Directed::Probe.reason().contains("不含"));
    assert!(egress::Directed::UserNamedFetch.reason().contains("点名"));
    assert!(egress::Directed::Probe.reason() != egress::Directed::UserNamedFetch.reason());
}

#[test]
fn the_policy_refuses_content_and_exempts_directed_departures_at_one_address() {
    let db = database();
    // A LAN address still leaves the device, so the default policy calls it
    // remote. The same destination is then asked under both classes.
    let remote = "http://192.168.1.20:11434/v1";

    let refused =
        egress::decide(&db, egress::Egress::Content(egress::Channel::Chat), remote).unwrap_err();
    assert_eq!(refused.code, egress::EGRESS_BLOCKED);
    assert_eq!(refused.status, StatusCode::BAD_REQUEST);

    for directed in [egress::Directed::Probe, egress::Directed::UserNamedFetch] {
        assert_eq!(
            egress::decide(&db, egress::Egress::Directed(directed), remote).unwrap(),
            egress::Verdict::Exempt(directed),
            "{directed:?} must not be gated"
        );
    }

    // An address the application chose is not a naming act, so the fetch class
    // refuses it — with its own code, because no policy value would let it out
    // and a screen offering the policy switch would offer the wrong fix.
    let invented = egress::decide(
        &db,
        egress::Egress::Directed(egress::Directed::AppChosenFetch),
        "https://example.org/page",
    )
    .unwrap_err();
    assert_eq!(invented.code, egress::FETCH_NOT_USER_NAMED);
    assert_eq!(invented.status, StatusCode::BAD_REQUEST);

    // Loopback stays usable for content, and the explicit allow is something an
    // already classified exemption does not need.
    assert!(
        egress::decide(
            &db,
            egress::Egress::Content(egress::Channel::Chat),
            "http://127.0.0.1:11434/v1"
        )
        .is_ok()
    );
    egress::set_policy(&db, egress::ALLOW_REMOTE).unwrap();
    assert_eq!(
        egress::decide(&db, egress::Egress::Directed(egress::Directed::Probe), remote).unwrap(),
        egress::Verdict::Exempt(egress::Directed::Probe)
    );
}

/// One request as the counting service saw it, built before the body is read so
/// the record keeps the headers too.
#[derive(Clone, Default)]
struct SeenRequest {
    method: String,
    path: String,
    authorization: Option<String>,
    body: String,
}

#[derive(Default)]
struct ProbeCounter {
    models: AtomicUsize,
    chat: AtomicUsize,
    other: AtomicUsize,
    requests: Mutex<Vec<SeenRequest>>,
}

impl ProbeCounter {
    async fn capture(&self, request: ExtractRequest) -> SeenRequest {
        let seen = SeenRequest {
            method: request.method().to_string(),
            // The whole target, query included: an address plus a query would be
            // more than the address, so it must not pass unnoticed.
            path: request
                .uri()
                .path_and_query()
                .map(|target| target.as_str().to_owned())
                .unwrap_or_else(|| "/".to_owned()),
            authorization: request
                .headers()
                .get("authorization")
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned),
            body: String::new(),
        };
        let body = request.into_body().collect().await.unwrap().to_bytes();
        SeenRequest {
            body: String::from_utf8_lossy(&body).into_owned(),
            ..seen
        }
    }

    fn remember(&self, seen: SeenRequest) {
        self.requests.lock().unwrap().push(seen);
    }

    fn recorded(&self) -> Vec<SeenRequest> {
        self.requests.lock().unwrap().clone()
    }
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

async fn http(app: &Router, method: &str, route: &str, value: Value) -> (StatusCode, String) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(route)
                .header("Authorization", format!("Bearer {}", "x".repeat(40)))
                .header("Content-Type", "application/json")
                .body(axum::body::Body::from(value.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

fn value(body: &str) -> Value {
    serde_json::from_str(body).unwrap_or_else(|error| panic!("{error}: {body}"))
}

#[tokio::test]
async fn discovery_and_the_connection_test_carry_only_the_address_and_the_credential() {
    let counter = Arc::new(ProbeCounter::default());
    let fixture = Router::new()
        .route(
            "/v1/models",
            get({
                let counter = counter.clone();
                move |request: ExtractRequest| {
                    let counter = counter.clone();
                    async move {
                        counter.models.fetch_add(1, Ordering::SeqCst);
                        let seen = counter.capture(request).await;
                        counter.remember(seen);
                        axum::Json(json!({
                            "data": [{"id": "fixture-chat"}, {"id": "fixture-embed"}],
                        }))
                    }
                }
            }),
        )
        .route(
            "/v1/chat/completions",
            post({
                let counter = counter.clone();
                move || {
                    let counter = counter.clone();
                    async move {
                        counter.chat.fetch_add(1, Ordering::SeqCst);
                        axum::Json(json!({
                            "choices": [{"message": {"role": "assistant", "content": "remote answer"}}],
                            "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                        }))
                    }
                }
            }),
        )
        .fallback({
            let counter = counter.clone();
            move || {
                let counter = counter.clone();
                async move {
                    counter.other.fetch_add(1, Ordering::SeqCst);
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
    let (status, body) = http(&app, "GET", "/api/egress-policy", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(value(&body)["audio_egress_policy"], json!(egress::LOCAL_ONLY));

    // Listing models is a probe: the default local-only policy does not refuse
    // it, because the only thing it sends is the address the user just typed and
    // the credential they pasted next to it.
    let (status, body) = http(
        &app,
        "POST",
        "/api/providers/models",
        json!({"kind": "openai", "base_url": base_url, "api_key": KEY}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(value(&body)["chat_models"], json!(["fixture-chat"]));
    assert_eq!(counter.models.load(Ordering::SeqCst), 1);
    assert_eq!(counter.other.load(Ordering::SeqCst), 0);

    // The connection test of the same kind is that same single request again.
    let (status, body) = http(
        &app,
        "POST",
        "/api/providers/test",
        json!({"kind": "openai", "base_url": base_url, "chat_model": "fixture-chat", "api_key": KEY}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(value(&body)["ok"], json!(true));
    assert_eq!(counter.models.load(Ordering::SeqCst), 2);

    // What went out is the whole story: an address, a credential, no material.
    // No body at all, and no other path on the fixture was ever asked for.
    let seen = counter.recorded();
    assert_eq!(seen.len(), 2, "a probe is exactly the request that lists models");
    for request in &seen {
        assert_eq!(request.method, "GET", "{}", request.path);
        assert_eq!(request.path, "/v1/models");
        assert_eq!(
            request.authorization.as_deref(),
            Some(format!("Bearer {KEY}").as_str())
        );
        assert!(
            request.body.is_empty(),
            "a probe must not carry a body: {}",
            request.body
        );
    }
    assert_eq!(counter.chat.load(Ordering::SeqCst), 0);
    assert_eq!(counter.other.load(Ordering::SeqCst), 0);

    // The contrast at the very same destination: what carries the user's own
    // material is refused under the same policy, and it sends nothing either.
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
    let refused = providers::chat(&state, &provider, "system", &message).await.unwrap_err();
    assert_eq!(refused.code, egress::EGRESS_BLOCKED);
    assert_eq!(counter.chat.load(Ordering::SeqCst), 0, "no chat request may leave");
    assert_eq!(counter.other.load(Ordering::SeqCst), 0);

    // And the same fixture answers once the user explicitly allows remote egress:
    // the zero above is the policy, not a destination that never worked.
    state
        .db(|db| egress::set_policy(db, egress::ALLOW_REMOTE).map(|_| ()))
        .await
        .unwrap();
    assert_eq!(
        providers::chat(&state, &provider, "system", &message).await.unwrap().0,
        "remote answer"
    );
    assert_eq!(counter.chat.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn a_page_the_user_names_keeps_the_fetchers_own_rule_and_is_not_policy_refused() {
    let pages = Arc::new(AtomicUsize::new(0));
    let fixture = Router::new().route(
        "/page",
        get({
            let pages = pages.clone();
            move || {
                let pages = pages.clone();
                async move {
                    pages.fetch_add(1, Ordering::SeqCst);
                    (
                        [(axum::http::header::CONTENT_TYPE, "text/html")],
                        "<html><body><p>正文。</p></body></html>",
                    )
                }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move { axum::serve(listener, fixture).await.unwrap() });

    let directory = tempfile::tempdir().unwrap();
    let state = AppState::open(&directory.path().join("core.db"), "x".repeat(40)).unwrap();
    let app = api::router(state.clone());

    // A private destination: the fetcher's own public-only rule is untouched by
    // this classification, and it refuses before a request exists.
    let (status, body) = http(
        &app,
        "POST",
        "/api/sources",
        json!({"title": "内网目标", "kind": "web", "url": format!("http://127.0.0.1:{port}/page")}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let refused = value(&body);
    assert_eq!(refused["code"], json!("validation"));
    assert!(
        refused["error"].as_str().unwrap().contains("内网地址"),
        "{body}"
    );
    assert_eq!(pages.load(Ordering::SeqCst), 0, "a private page never gets a request");

    // A remote destination is offered the request instead: it is the address the
    // user named, so the content policy has nothing to refuse, and that
    // difference in the error is what proves no gate was added in silence. The
    // name is reserved, so the attempt stops at name resolution.
    let remote = "https://egress-fixture.invalid/page";
    assert!(
        !egress::is_local_destination(remote),
        "the destination has to count as remote, or this proves nothing"
    );
    let (status, body) = http(
        &app,
        "POST",
        "/api/sources",
        json!({"title": "远端目标", "kind": "web", "url": remote}),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    let attempted = value(&body);
    assert_ne!(
        attempted["code"],
        json!(egress::EGRESS_BLOCKED),
        "the fetch is not gated by the content policy: {body}"
    );

    // Neither attempt invented a source.
    let (status, body) = http(&app, "GET", "/api/sources", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(value(&body)["items"], json!([]));
    server.abort();
}
