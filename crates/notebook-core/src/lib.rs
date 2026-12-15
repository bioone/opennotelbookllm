//! Native Open Notebook desktop service. No Python or external database runtime.
pub mod api;
mod anchors;
pub mod artifacts;
mod artifact_catalog;
mod ask;
mod citation_resolve;
mod connected_apps;
mod context_plan;
mod data_tables;
mod interactive;
mod outbound_tools;
#[cfg(test)]
mod sharing;
#[cfg(test)]
mod sync_policy;
#[cfg(test)]
mod pairing_policy;
#[cfg(test)]
mod animation_policy;
#[cfg(test)]
mod comic_policy;
#[cfg(test)]
mod comparison_policy;
pub mod egress;
pub(crate) mod epub_chapters;
mod evidence;
mod index_rebuild;
mod insights;
pub mod job_steps;
mod job_notifications;
mod jobs;
mod library_search;
mod live_chat;
mod credential;
mod mcp;
mod notebook_chat;
pub mod note_origins;
mod note_revisions;
mod podcast;
mod podcast_playback;
pub mod providers;
mod record_index;
mod portable_copy;
mod research_candidates;
mod research_reports;
mod quizzes;
mod learning;
mod learning_overviews;
mod memory;
mod mind_maps;
mod infographics;
mod visual_answers;
mod grounded_reply;
mod slides;
mod video;
pub mod retrieval;
pub mod retrieval_perf;
mod source_chat;
mod source_imports;
pub use source_imports::verify_legacy_pdf_identities;
mod source_library;
mod source_guide;
mod source_tags;
pub mod store;
mod studio_evidence;
mod studio_jobs;
pub mod transfer;
mod transformations;
pub(crate) mod usage_ledger;
pub mod workspace_backup;

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
};
use tokio::sync::RwLock;

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}
pub type Result<T> = std::result::Result<T, ApiError>;
impl ApiError {
    pub fn validation(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "validation",
            message: message.into(),
        }
    }
    pub fn missing(what: &str) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "not_found",
            message: format!("{what}不存在或已删除"),
        }
    }
    pub fn provider(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_GATEWAY,
            code: "provider",
            message: message.into(),
        }
    }
    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal",
            message: message.into(),
        }
    }
}
impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for ApiError {}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({"error": self.message, "code": self.code})),
        )
            .into_response()
    }
}
impl From<rusqlite::Error> for ApiError {
    fn from(error: rusqlite::Error) -> Self {
        eprintln!("sqlite: {error}");
        Self::internal("本地数据库操作失败；请重试或检查数据目录是否可写")
    }
}
impl From<serde_json::Error> for ApiError {
    fn from(error: serde_json::Error) -> Self {
        eprintln!("json: {error}");
        Self::validation("JSON 数据格式无效")
    }
}

#[derive(Clone)]
pub struct AppState {
    pub(crate) connection: Arc<Mutex<Connection>>,
    pub(crate) db_path: std::path::PathBuf,
    pub(crate) lexical_build: Arc<std::sync::atomic::AtomicBool>,
    pub(crate) lexical_wakeup: Arc<std::sync::atomic::AtomicUsize>,
    pub(crate) readers: Arc<Mutex<Vec<Connection>>>,
    pub(crate) assets: std::path::PathBuf,
    pub(crate) keys: Arc<RwLock<HashMap<String, providers::ProviderCredential>>>,
    pub(crate) token: Arc<String>,
    pub(crate) provider_config_lock: Arc<RwLock<()>>,
    pub(crate) client: reqwest::Client,
    job_slots: Arc<tokio::sync::Semaphore>,
    scheduler_paused: Arc<RwLock<bool>>,
    job_cancellations: tokio::sync::watch::Sender<()>,
    ask_live: Arc<Mutex<HashMap<String, Value>>>,
    ask_updates: tokio::sync::watch::Sender<()>,
    pub(crate) session_locks: Arc<RwLock<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
}
impl AppState {
    pub fn open(path: &Path, token: String) -> Result<Self> {
        if token.len() < 32 {
            return Err(ApiError::validation(
                "ON_SESSION_TOKEN 必须至少包含 32 个字符",
            ));
        }
        let connection = Connection::open(path)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        store::initialize(&connection)?;
        let assets = path.with_file_name("assets");
        source_library::retry_file_cleanup(&connection, &assets)?;
        podcast::cleanup_orphan_audio(&connection, &assets)?;
        video::shorts::cleanup_orphans(&connection, &assets)?;
        video::cinematic::cleanup_orphans(&connection, &assets)?;
        source_imports::reconcile(&connection, &assets)?;
        // A render whose record claims a film the directory lost (only reachable
        // by a workspace written before the record/film write order was fixed)
        // blocks the whole workspace from being exported; demote it to the
        // degradation it already is.
        video::recover_publications(&connection, &assets)?;
        video::reconcile_records(&assets);
        // The policy's promise is that a user's material does not leave this
        // machine, and "local" is decided by looking at the destination address.
        // An HTTP proxy would make that decision meaningless: the client would
        // connect to the proxy instead, and the material would leave through a
        // destination the policy never inspected. The desktop passes its whole
        // environment to this process, so HTTP_PROXY/ALL_PROXY are inherited and
        // reqwest honours them by default. Refuse proxies outright; a user who
        // needs one can still reach a remote model by explicitly allowing it.
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(std::time::Duration::from_secs(120))
            .connect_timeout(std::time::Duration::from_secs(15))
            .build()
            .map_err(|_| ApiError::internal("无法初始化 HTTP 客户端"))?;
        // Old v10 PDF rows keep their legacy identity until their managed bytes
        // are actually verified. Run bounded batches off the write lock.
        let assets_for_backfill = assets.clone();
        let state = Self {
            connection: Arc::new(Mutex::new(connection)),
            db_path: path.to_path_buf(),
            lexical_build: Default::default(),
            lexical_wakeup: Default::default(),
            readers: Arc::new(Mutex::new(Vec::with_capacity(8))),
            assets,
            keys: Arc::new(RwLock::new(HashMap::new())),
            token: Arc::new(token),
            provider_config_lock: Arc::new(RwLock::new(())),
            client,
            job_slots: Arc::new(tokio::sync::Semaphore::new(
                std::env::var("ON_JOB_CONCURRENCY")
                    .ok()
                    .and_then(|v| v.parse::<usize>().ok())
                    .filter(|&n| (1..=16).contains(&n))
                    .unwrap_or(2),
            )),
            scheduler_paused: Arc::new(RwLock::new(matches!(
                std::env::var("ON_DEFER_SCHEDULER").as_deref(),
                Ok("1")
            ))),
            job_cancellations: tokio::sync::watch::channel(()).0,
            ask_live: Default::default(),
            ask_updates: tokio::sync::watch::channel(()).0,
            session_locks: Arc::new(RwLock::new(HashMap::new())),
        };
        state.spawn_identity_backfill(assets_for_backfill);
        job_steps::spawn_scheduler(state.clone());
        retrieval::lexical_index::prebuild(&state);
        Ok(state)
    }

    /// Verifies legacy PDF identities in bounded batches. Failures are logged and
    /// retried on the next start; they never block opening the workspace.
    ///
    /// A plain OS thread, not a Tokio task: `open` is also called from
    /// synchronous callers such as workspace restore validation, which have no
    /// reactor, and the work here is blocking file I/O anyway.
    fn spawn_identity_backfill(&self, assets: std::path::PathBuf) {
        // One pass at a time. Opening a workspace repeatedly, as the tests do,
        // must not pile up threads that all contend for the same connection.
        static RUNNING: std::sync::atomic::AtomicBool =
            std::sync::atomic::AtomicBool::new(false);
        if RUNNING.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let connection = self.connection.clone();
        std::thread::spawn(move || {
            let result = connection
                .lock()
                .map_err(|_| ApiError::internal("数据库连接不可用"))
                .and_then(|connection| {
                    verify_legacy_pdf_identities(&connection, &assets)?;
                    // Reclaim parses nobody can read any more, in a bounded
                    // batch, so version history cannot grow without limit.
                    store::reclaim_versions(&connection, 200)
                });
            RUNNING.store(false, std::sync::atomic::Ordering::SeqCst);
            if let Err(error) = result {
                eprintln!("legacy PDF identity verification deferred: {error}");
            }
        });
    }
    pub async fn db<T, F>(&self, f: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    {
        let connection = self.connection.clone();
        tokio::task::spawn_blocking(move || {
            let mut connection = connection
                .lock()
                .map_err(|_| ApiError::internal("数据库连接不可用，请重启应用"))?;
            f(&mut connection)
        })
        .await
        .map_err(|_| ApiError::internal("数据库任务中断"))?
    }
    pub async fn db_read<T, F>(&self, f: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T> + Send + 'static,
    {
        if self.db_path == Path::new(":memory:") {
            return self.db(move |conn| f(conn)).await;
        }
        let readers = self.readers.clone();
        let db_path = self.db_path.clone();
        tokio::task::spawn_blocking(move || {
            let pooled = readers
                .lock()
                .map_err(|_| ApiError::internal("数据库连接池不可用，请重启应用"))?
                .pop();
            let conn = match pooled {
                Some(conn) => conn,
                None => {
                    let conn = Connection::open_with_flags(
                        &db_path,
                        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
                    )?;
                    conn.busy_timeout(std::time::Duration::from_secs(5))?;
                    conn.execute_batch("PRAGMA query_only=ON; PRAGMA foreign_keys=ON;")?;
                    conn
                }
            };
            let result = f(&conn);
            if let Ok(mut pool) = readers.lock()
                && pool.len() < 8
            {
                pool.push(conn);
            }
            result
        })
        .await
        .map_err(|_| ApiError::internal("数据库读取中断"))?
    }
    pub async fn session_lock(&self, session: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.session_locks
            .write()
            .await
            .entry(session.to_owned())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }
}
pub fn run_mcp(data_dir: &Path, connector: Option<&str>) -> std::result::Result<(), Box<dyn std::error::Error>> {
    mcp::run(data_dir, connector)
}

pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub fn required(body: &Value, key: &str, max: usize) -> Result<String> {
    let value = body
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::validation(format!("缺少文本字段 {key}")))?;
    if value.trim().is_empty() || value.chars().count() > max || value.contains('\0') {
        return Err(ApiError::validation(format!(
            "{key} 不能为空、包含空字符或超过 {max} 个字符"
        )));
    }
    Ok(value.to_string())
}
pub fn optional_text(body: &Value, key: &str, max: usize) -> Result<Option<String>> {
    match body.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(v)) if v.chars().count() <= max && !v.contains('\0') => {
            Ok(Some(v.clone()))
        }
        _ => Err(ApiError::validation(format!(
            "{key} 必须是最多 {max} 个字符的文本"
        ))),
    }
}
pub fn source_selection(body: &Value) -> Result<Option<Vec<String>>> {
    match body.get("source_ids") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(values)) if values.len() <= 1000 => values
            .iter()
            .map(|v| {
                v.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| ApiError::validation("source_ids 必须是字符串列表"))
            })
            .collect::<Result<Vec<_>>>()
            .map(Some),
        _ => Err(ApiError::validation("source_ids 必须是最多 1000 项的列表")),
    }
}
