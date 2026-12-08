//! T11-B. Research candidates have to come from a real search over the network,
//! and that request is exactly what the egress policy is allowed to stop.
//!
//! Both facts are observable here without the public internet: a MediaWiki-shaped
//! fixture stands in for the configured search endpoint, it runs on this host's
//! non-loopback address so a local-only policy must classify it as remote, and it
//! counts every request it receives. A request that is refused must therefore be
//! visible as a count of zero, and an allowed one as a count of one.
use axum::{
    Json, Router,
    body::Body,
    extract::Query,
    http::{Request, StatusCode},
    routing::get,
};
use http_body_util::BodyExt;
use open_notebook_core::{AppState, api};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tower::ServiceExt;

/// The address the operating system would use for an outbound route. A UDP
/// connect only records the peer, so no packet is sent, and the result is not
/// loopback, which is what makes the fixture count as remote.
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

/// The three pages the fixture search returns, deliberately out of rank order so
/// a run that kept the transport order instead of the search order would fail.
/// The addresses are percent-encoded the way the real action API answers, so the
/// canonical form the run stores is the one this endpoint actually produced.
fn fixture_pages() -> Value {
    json!([
        {
            "pageid": 12, "index": 2, "title": "湿润条件",
            "fullurl": "https://zh.wikipedia.org/wiki/%E6%B9%BF%E6%B6%A6%E6%9D%A1%E4%BB%B6",
            "extract": "35 °C 湿润条件下中位响应时间 0.12 s。",
        },
        {
            "pageid": 11, "index": 1, "title": "干燥条件",
            "fullurl": "https://zh.wikipedia.org/wiki/%E5%B9%B2%E7%87%A5%E6%9D%A1%E4%BB%B6",
            "extract": "20 °C 干燥条件下中位响应时间 80 ms。",
        },
        {
            // The endpoint found the page but returned nothing readable, which is
            // the one case a candidate must never pretend to offer.
            "pageid": 13, "index": 3, "title": "工作电压",
            "fullurl": "https://zh.wikipedia.org/wiki/%E5%B7%A5%E4%BD%9C%E7%94%B5%E5%8E%8B",
            "extract": "",
        },
    ])
}

struct SearchFixture {
    /// Reached through the machine's non-loopback address, so the default policy
    /// treats it as a remote destination.
    base_url: String,
    hits: Arc<AtomicUsize>,
    queries: Arc<Mutex<Vec<String>>>,
    paths: Arc<Mutex<Vec<String>>>,
    server: tokio::task::JoinHandle<()>,
}

impl SearchFixture {
    async fn start() -> Self {
        let hits = Arc::new(AtomicUsize::new(0));
        let queries = Arc::new(Mutex::new(Vec::new()));
        let paths = Arc::new(Mutex::new(Vec::new()));
        let service = Router::new().route(
            "/w/api.php",
            get({
                let hits = hits.clone();
                let queries = queries.clone();
                let paths = paths.clone();
                move |Query(params): Query<HashMap<String, String>>| {
                    let hits = hits.clone();
                    let queries = queries.clone();
                    let paths = paths.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        paths.lock().unwrap().push("/w/api.php".to_owned());
                        queries
                            .lock()
                            .unwrap()
                            .push(params.get("gsrsearch").cloned().unwrap_or_default());
                        Json(json!({"batchcomplete": true, "query": {"pages": fixture_pages()}}))
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("0.0.0.0:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, service).await.unwrap() });
        Self {
            base_url: format!("http://{}:{port}", non_loopback_address()),
            hits,
            queries,
            paths,
            server,
        }
    }

    fn requests(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }
}

impl Drop for SearchFixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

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
    // A rejected body is not always JSON, and a test that panics while parsing
    // the failure says less than one that shows it.
    let parsed = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
    (status, parsed)
}

async fn get_json(app: &Router, route: &str) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(route)
                .header("Authorization", format!("Bearer {}", "x".repeat(40)))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn open_state(directory: &std::path::Path) -> AppState {
    AppState::open(&directory.join("core.db"), "x".repeat(40)).unwrap()
}

async fn new_notebook(app: &Router) -> String {
    let (status, book) = call(app, "POST", "/api/notebooks", json!({"name": "联网检索"})).await;
    assert_eq!(status, StatusCode::OK, "{book}");
    book["id"].as_str().unwrap().to_owned()
}

// A live run is the one that carries no recording: the core has to go and search.
fn live_body(fixture: &SearchFixture, question: &str) -> Value {
    json!({
        "query": question, "mode": "fast", "budget": 1,
        "search_base_url": fixture.base_url,
    })
}

#[tokio::test]
async fn a_local_only_policy_refuses_a_live_search_before_any_request_is_sent() {
    let fixture = SearchFixture::start().await;
    let directory = tempfile::tempdir().unwrap();
    let state = open_state(directory.path()).await;
    let app = api::router(state.clone());
    let book = new_notebook(&app).await;

    let (status, refused) = call(
        &app,
        "POST",
        &format!("/api/notebooks/{book}/research-runs"),
        live_body(&fixture, "传感器响应时间"),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    assert_eq!(refused["code"], "egress_blocked", "{refused}");
    assert!(
        refused["error"].as_str().unwrap_or_default().contains("仅本机"),
        "the refusal must name the policy: {refused}"
    );
    assert_eq!(
        fixture.requests(),
        0,
        "a local-only policy must send no search request to a remote endpoint"
    );
    assert!(
        fixture.queries.lock().unwrap().is_empty(),
        "the question must not have left the machine"
    );

    // The same call must work exactly once after an explicit allow.
    let (status, allowed) = call(
        &app,
        "PATCH",
        "/api/egress-policy",
        json!({"audio_egress_policy": "allow_remote"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{allowed}");
    let (status, run) = call(
        &app,
        "POST",
        &format!("/api/notebooks/{book}/research-runs"),
        live_body(&fixture, "传感器响应时间"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(
        fixture.requests(),
        1,
        "an explicit allow must send exactly one search request"
    );
    assert_eq!(fixture.paths.lock().unwrap().as_slice(), ["/w/api.php"]);
    assert_eq!(
        fixture.queries.lock().unwrap().as_slice(),
        ["传感器响应时间"],
        "the real question has to be what was searched for"
    );
    assert_eq!(run["origin"], "live");
    assert_eq!(run["provider"], "mediawiki");
}

#[tokio::test]
async fn a_live_run_takes_its_candidates_from_the_search_response() {
    let fixture = SearchFixture::start().await;
    let directory = tempfile::tempdir().unwrap();
    let state = open_state(directory.path()).await;
    state
        .db(|db| open_notebook_core::egress::set_policy(db, "allow_remote").map(|_| ()))
        .await
        .unwrap();
    let app = api::router(state.clone());
    let book = new_notebook(&app).await;

    let (status, run) = call(
        &app,
        "POST",
        &format!("/api/notebooks/{book}/research-runs"),
        live_body(&fixture, "传感器响应时间"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["origin"], "live");
    assert_eq!(run["provider"], "mediawiki");
    assert_eq!(run["status"], "review");
    assert_eq!(run["queries_used"], 1);
    assert_eq!(run["counts"]["candidates"], 3);
    // The search order, not the transport order: index 1 is first.
    let titles = run["candidates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["title"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(titles, ["干燥条件", "湿润条件", "工作电压"]);
    assert_eq!(
        run["candidates"][0]["url"],
        "https://zh.wikipedia.org/wiki/%E5%B9%B2%E7%87%A5%E6%9D%A1%E4%BB%B6"
    );
    assert_eq!(run["candidates"][0]["excerpt"], "20 °C 干燥条件下中位响应时间 80 ms。");
    assert_eq!(run["candidates"][0]["state"], "discovered");
    // A page the endpoint returned without readable text is a candidate that
    // cannot be imported, never one that pretends to have a body.
    assert_eq!(run["candidates"][2]["state"], "unreadable");

    let run_id = run["id"].as_str().unwrap().to_owned();
    let (status, stored) = get_json(&app, &format!("/api/research-runs/{run_id}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stored["origin"], "live");
    assert_eq!(stored["provider"], "mediawiki");
    assert_eq!(stored["counts"], json!({"candidates": 3, "approved": 0, "imported": 0}));

    // Reading and importing the readable candidate still publishes it through the
    // existing web-source identity, with the text the search returned.
    let candidate = run["candidates"][0]["id"].as_str().unwrap().to_owned();
    let (status, _) = call(
        &app,
        "POST",
        &format!("/api/research-runs/{run_id}/candidates/{candidate}/read"),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let rejected = run["candidates"]
        .as_array()
        .unwrap()
        .iter()
        .skip(1)
        .map(|item| item["id"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    let (status, decided) = call(
        &app,
        "POST",
        &format!("/api/research-runs/{run_id}/decide"),
        json!({"approved": [candidate], "rejected": rejected}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{decided}");
    assert_eq!(decided["counts"], json!({"candidates": 3, "approved": 1, "imported": 1}));

    // A restart must not turn a searched run into a replayed one: provenance is
    // part of the run, not something the current request happens to know.
    drop(app);
    let reopened = open_state(directory.path()).await;
    let restarted = api::router(reopened.clone());
    let (status, after) = get_json(&restarted, &format!("/api/research-runs/{run_id}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(after["origin"], "live");
    assert_eq!(after["provider"], "mediawiki");
    assert_eq!(after["counts"]["imported"], 1);
    assert_eq!(fixture.requests(), 1, "reopening the workspace must not search again");
}

#[tokio::test]
async fn the_recording_path_stays_offline_and_is_reported_as_replay() {
    let fixture = SearchFixture::start().await;
    let directory = tempfile::tempdir().unwrap();
    let state = open_state(directory.path()).await;
    // Even with remote egress allowed, a recorded run must not touch a search
    // endpoint: that path exists for deterministic playback.
    state
        .db(|db| open_notebook_core::egress::set_policy(db, "allow_remote").map(|_| ()))
        .await
        .unwrap();
    let app = api::router(state.clone());
    let book = new_notebook(&app).await;

    let (status, run) = call(
        &app,
        "POST",
        &format!("/api/notebooks/{book}/research-runs"),
        json!({
            "query": "传感器响应时间", "mode": "fast", "budget": 1,
            "search_base_url": fixture.base_url,
            "recording": {"id": "sensor-search-v1", "queries": [{"q": "传感器响应时间", "hits": [
                {"url": "https://example.org/dry", "title": "干燥条件", "excerpt": "录制的摘要", "readable": true, "text": "录制的正文。"}
            ]}]},
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["origin"], "replay");
    assert_eq!(run["provider"], "recording");
    assert_eq!(run["counts"]["candidates"], 1);
    assert_eq!(fixture.requests(), 0, "a recorded run must not search");
}
