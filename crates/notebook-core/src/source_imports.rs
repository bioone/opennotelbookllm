//! Initial source imports stage work outside every library and notebook view.
mod assets;
mod files;
mod identity_check;
pub(crate) use assets::{original_extensions, raw_digest, reconcile, verify_legacy_identities};
pub(crate) use assets::{image_original_path, verified_image};

use crate::{
    ApiError, AppState, Result, api, egress, epub_chapters, id, insights, jobs, now, providers,
    retrieval, source_library, store,
};
use axum::{Json, Router, extract::State, http::StatusCode, routing::get};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    sync::Arc,
};
use tokio::sync::oneshot;

const MAX_ITEMS: usize = 50;
const MAX_RETAINED_INPUTS: i64 = 100;
const KIND: &str = "source_import";

/// Verifies pending legacy PDF identities against the managed originals in
/// `assets`. A row whose original cannot be read stays on its legacy key, so a
/// text snapshot is never rebound to a file this run did not actually check.
pub fn verify_legacy_pdf_identities(
    db: &Connection,
    assets: &std::path::Path,
) -> Result<usize> {
    verify_legacy_identities(db, |source_id| {
        let file = assets.join(format!("{source_id}.pdf"));
        match std::fs::symlink_metadata(&file) {
            Ok(meta) if meta.file_type().is_file() => raw_digest(&file).map(Some),
            Ok(_) => Ok(None),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    })
}

pub(crate) fn routes() -> Router<AppState> {    Router::new()
        .route("/api/source-imports", get(history).post(start))
        .route(
            "/api/source-imports/{id}/file",
            get(files::file_input).post(files::finish_file),
        )
        .route(
            "/api/source-import-settings",
            get(settings).patch(update_settings),
        )
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE source_imports (
            job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
            batch_id TEXT NOT NULL, position INTEGER NOT NULL, label TEXT NOT NULL,
            input TEXT, asset_name TEXT
         );
         CREATE INDEX idx_source_import_batch ON source_imports(batch_id,position);
         CREATE INDEX idx_source_import_asset ON source_imports(asset_name) WHERE asset_name IS NOT NULL;
         CREATE TABLE source_import_settings (
            id INTEGER PRIMARY KEY CHECK(id=1),
            embedding TEXT NOT NULL CHECK(embedding IN ('ask','always','never'))
         );
         INSERT INTO source_import_settings(id,embedding) VALUES(1,'ask');
         UPDATE schema_meta SET version=9;",
    )?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Submission {
    items: Vec<Input>,
    #[serde(default)]
    notebook_ids: Vec<String>,
    #[serde(default)]
    transformation_ids: Vec<String>,
    #[serde(default)]
    embed: Option<bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Input {
    Text {
        title: String,
        content: String,
    },
    Web {
        url: String,
        title: Option<String>,
        /// Set once this address has been fetched and its bytes staged. A page
        /// leaves it unset: only a fetched PDF needs the desktop extractor, and
        /// only a staged PDF has an original whose digest is its identity.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        staged: Option<String>,
        /// Where the fetch landed, kept beside the requested address once the
        /// bytes are staged for extraction. Review information, never identity.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        final_url: Option<String>,
    },
    File {
        name: String,
        asset: String,
        title: Option<String>,
    },
    UnreadableFile {
        name: String,
    },
}

impl Input {
    fn normalize(&mut self, batch: bool, directory: &std::path::Path) -> Result<String> {
        match self {
            Self::Text { title, content } => {
                valid_title(title)?;
                if content.trim().is_empty()
                    || content.contains('\0')
                    || content.chars().count() > 8_000_000
                {
                    return Err(ApiError::validation("请输入不超过 800 万字符的有效正文"));
                }
                Ok(title.clone())
            }
            Self::Web { url, title, .. } => {
                if url.len() > 8192 || url.chars().any(char::is_control) {
                    return Err(ApiError::validation("网页地址无效或过长"));
                }
                let mut parsed = url::Url::parse(url.trim())
                    .map_err(|_| ApiError::validation("网页地址无效"))?;
                providers::validate_web_url(&parsed)?;
                parsed.set_fragment(None);
                *url = parsed.to_string();
                if batch {
                    *title = None;
                }
                if let Some(title) = title {
                    valid_title(title)?;
                }
                Ok(title.clone().unwrap_or_else(|| web_label(&parsed)))
            }
            Self::File { name, asset, title } => {
                assets::Asset::parse(asset)?.staged(directory)?;
                valid_title(name)?;
                if batch {
                    *title = None;
                }
                if let Some(title) = title {
                    valid_title(title)?;
                }
                Ok(title.clone().unwrap_or_else(|| name.clone()))
            }
            Self::UnreadableFile { .. } => Err(ApiError::validation(
                "无法读取文件；请选择不超过 50 MB 的 PDF、TXT 或 Markdown 后重试",
            )),
        }
    }

    fn asset(&self) -> Option<&str> {
        match self {
            Self::File { asset, .. } => Some(asset),
            Self::Web { staged, .. } => staged.as_deref(),
            _ => None,
        }
    }

    fn error_label(&self, position: usize) -> String {
        match self {
            Self::File { name, .. } | Self::UnreadableFile { name }
                if valid_title(name).is_ok() =>
            {
                name.clone()
            }
            _ => format!("资料 {}", position + 1),
        }
    }
}

fn valid_title(title: &str) -> Result<()> {
    if title.trim().is_empty() || title.contains('\0') || title.chars().count() > 500 {
        return Err(ApiError::validation(
            "资料标题须为 1 至 500 个字符，不能包含空字符",
        ));
    }
    Ok(())
}

fn web_label(url: &url::Url) -> String {
    format!("{}{}", url.host_str().unwrap_or("网页资料"), url.path())
        .chars()
        .take(500)
        .collect()
}

async fn history(State(state): State<AppState>) -> Result<Json<Vec<Value>>> {
    Ok(Json(state.db(|db| store::list_import_jobs(db)).await?))
}

#[derive(Deserialize, Serialize)]
struct Recipe {
    notebooks: Vec<String>,
    template_ids: Vec<String>,
    provider_ids: Vec<String>,
    embedding_provider_id: Option<String>,
}

struct Models {
    runs: insights::Runs,
    embedding: Option<providers::ProviderSnapshot>,
}

impl Recipe {
    async fn prepare(&mut self, state: &AppState) -> Result<insights::Runs> {
        let runs =
            insights::prepare(state, self.template_ids.clone(), None, &self.provider_ids).await?;
        self.provider_ids = runs
            .iter()
            .map(|(_, provider)| jobs::resolved_provider_id(provider))
            .collect::<Result<_>>()?;
        Ok(runs)
    }

    async fn resume(&mut self, state: &AppState) -> Result<Arc<Models>> {
        let embedding = if let Some(model_id) = &self.embedding_provider_id {
            let provider = providers::snapshot(state, Some(model_id.clone())).await?;
            jobs::check_embedding_model(&provider)?;
            Some(provider)
        } else {
            None
        };
        Ok(Arc::new(Models {
            runs: self.prepare(state).await?,
            embedding,
        }))
    }
}

fn validate_ids(ids: &[String], limit: usize) -> Result<()> {
    let mut seen = HashSet::new();
    if ids.len() > limit
        || ids.iter().any(|id| {
            id.trim().is_empty() || id.len() > 100 || id.contains('\0') || !seen.insert(id)
        })
    {
        return Err(ApiError::validation(
            "所选笔记本或模板数量超限，或存在无效、重复的 ID",
        ));
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum EmbeddingMode {
    Ask,
    Always,
    Never,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    default_embedding_option: EmbeddingMode,
}

fn embedding_mode(db: &Connection) -> Result<EmbeddingMode> {
    let value: String = db.query_row(
        "SELECT embedding FROM source_import_settings WHERE id=1",
        [],
        |row| row.get(0),
    )?;
    match value.as_str() {
        "ask" => Ok(EmbeddingMode::Ask),
        "always" => Ok(EmbeddingMode::Always),
        "never" => Ok(EmbeddingMode::Never),
        _ => Err(ApiError::internal("导入 embedding 设置无效")),
    }
}

async fn settings(State(state): State<AppState>) -> Result<Json<Settings>> {
    Ok(Json(Settings {
        default_embedding_option: state.db(|db| embedding_mode(db)).await?,
    }))
}

async fn update_settings(
    State(state): State<AppState>,
    Json(settings): Json<Settings>,
) -> Result<Json<Settings>> {
    let value = match settings.default_embedding_option {
        EmbeddingMode::Ask => "ask",
        EmbeddingMode::Always => "always",
        EmbeddingMode::Never => "never",
    };
    state
        .db(move |db| {
            db.execute(
                "UPDATE source_import_settings SET embedding=?1 WHERE id=1",
                [value],
            )?;
            Ok(())
        })
        .await?;
    Ok(Json(settings))
}

async fn new_embedding(
    state: &AppState,
    choice: Option<bool>,
) -> Result<Option<providers::ProviderSnapshot>> {
    let required = match state.db(|db| embedding_mode(db)).await? {
        EmbeddingMode::Never => return Ok(None),
        EmbeddingMode::Always => true,
        EmbeddingMode::Ask if choice == Some(false) => return Ok(None),
        EmbeddingMode::Ask => choice == Some(true),
    };
    let model = async {
        let provider = providers::snapshot(state, None).await?;
        jobs::check_embedding_model(&provider)?;
        Ok::<_, ApiError>(provider)
    }
    .await;
    match model {
        Ok(provider) => Ok(Some(provider)),
        Err(error) if !required && error.code == "validation" => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) fn verify_notebooks(db: &Connection, notebooks: &[String]) -> Result<()> {
    if notebooks.is_empty() {
        return Ok(());
    }
    let available: i64 = db.query_row(
        "SELECT COUNT(*) FROM notebooks WHERE id IN (SELECT value FROM json_each(?1))",
        [serde_json::to_string(notebooks)?],
        |row| row.get(0),
    )?;
    if available != notebooks.len() as i64 {
        return Err(ApiError::missing("选择的笔记本"));
    }
    Ok(())
}

async fn start(
    State(state): State<AppState>,
    Json(body): Json<Submission>,
) -> Result<(StatusCode, Json<Vec<Value>>)> {
    if body.items.is_empty() || body.items.len() > MAX_ITEMS {
        return Err(ApiError::validation("一次请选择 1 至 50 份资料"));
    }
    validate_ids(&body.notebook_ids, 100)?;
    validate_ids(&body.transformation_ids, insights::MAX_TEMPLATES_PER_JOB)?;

    let (sender, receiver) = oneshot::channel();
    tokio::spawn(async move {
        let _ = sender.send(admit(&state, body).await);
    });
    let receipts = receiver
        .await
        .map_err(|_| ApiError::internal("资料导入在入队时中断"))??;
    Ok((StatusCode::ACCEPTED, Json(receipts)))
}

async fn admit(state: &AppState, body: Submission) -> Result<Vec<Value>> {
    let embedding = new_embedding(state, body.embed).await?;
    let mut recipe = Recipe {
        notebooks: body.notebook_ids,
        template_ids: body.transformation_ids,
        provider_ids: Vec::new(),
        embedding_provider_id: embedding
            .as_ref()
            .map(jobs::resolved_provider_id)
            .transpose()?,
    };
    let models = Arc::new(Models {
        runs: recipe.prepare(state).await?,
        embedding,
    });
    let notebooks = recipe.notebooks.clone();
    let directory = state.assets.clone();
    let receipts = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        verify_notebooks(&tx, &recipe.notebooks)?;
        let retained: i64 = tx.query_row("SELECT COUNT(*) FROM source_imports WHERE input IS NOT NULL", [], |r| r.get(0))?;
        if retained + body.items.len() as i64 > MAX_RETAINED_INPUTS {
            return Err(jobs::conflict("导入暂存达到上限；请等待正在处理的资料，或在导入记录中丢弃不再需要的失败项"));
        }
        let batch = id();
        let encoded = serde_json::to_string(&recipe)?;
        let mut receipts = Vec::with_capacity(body.items.len());
        let multiple = body.items.len() > 1;
        for (i, mut item) in body.items.into_iter().enumerate() {
            let job = id();
            let normalized = item.normalize(multiple, &directory);
            let phase = if normalized.is_ok() && item.asset().is_some() { "extract" } else { "queued" };
            insert_job(&tx, &job, phase, &encoded, None)?;
            let (label, input, asset) = match normalized {
                Ok(label) => {
                    if let Some(asset) = item.asset() {
                        let reserved: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM source_imports WHERE asset_name=?1)", [asset], |r| r.get(0))?;
                        if reserved { return Err(jobs::conflict("文件副本已用于另一个导入")); }
                    }
                    (label, Some(serde_json::to_string(&item)?), item.asset())
                },
                Err(error) => {
                    store::set_job(&tx, &job, "failed", Some(&error.message))?;
                    (item.error_label(i), None, None)
                }
            };
            tx.execute("INSERT INTO source_imports(job_id,batch_id,position,label,input,asset_name) VALUES(?1,?2,?3,?4,?5,?6)",
                params![job,batch,i as i64,label,input,asset])?;
            receipts.push(store::job(&tx, &job)?);
        }
        tx.commit()?;
        Ok(receipts)
    }).await?;
    for receipt in &receipts {
        if receipt["status"] == "queued" && receipt["phase"] == "queued" {
            launch(state, receipt, &notebooks, &models, ExtractedInput::default());
        }
    }
    Ok(receipts)
}

fn insert_job(
    db: &Connection,
    job: &str,
    phase: &str,
    recipe: &str,
    parent: Option<&str>,
) -> Result<()> {
    db.execute(
        "INSERT INTO jobs(id,kind,status,phase,created_at,updated_at,recipe,retry_of)
        VALUES(?1,?2,'queued',?3,?4,?4,?5,?6)",
        params![job, KIND, phase, now(), recipe, parent],
    )?;
    Ok(())
}

pub(crate) async fn retry(state: AppState, parent: String) -> Result<(StatusCode, Json<Value>)> {
    let (sender, receiver) = oneshot::channel();
    tokio::spawn(async move {
        let _ = sender.send(readmit(&state, parent).await);
    });
    let receipt = receiver
        .await
        .map_err(|_| ApiError::internal("资料导入在重试入队时中断"))??;
    Ok((StatusCode::ACCEPTED, Json(receipt)))
}

async fn readmit(state: &AppState, parent: String) -> Result<Value> {
    let previous = parent.clone();
    let (existing, encoded) = state
        .db(move |db| {
            if let Some(receipt) = jobs::retry_receipt(db, &previous)? {
                return Ok((Some(receipt), None));
            }
            if store::job(db, &previous)?["retryable"] != true {
                return Err(jobs::conflict("只有仍有导入内容的失败任务可重试"));
            }
            let lookup: (String, bool) = db.query_row(
                "SELECT recipe,asset_name IS NOT NULL FROM jobs JOIN source_imports ON id=job_id WHERE id=?1",
                [&previous], |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            Ok((None, Some(lookup)))
        })
        .await?;
    if let Some(existing) = existing {
        return Ok(existing);
    }
    let (encoded, file) = encoded.ok_or_else(|| ApiError::internal("没有保存导入参数"))?;
    let mut recipe: Recipe = serde_json::from_str(&encoded)?;
    let models = if file {
        None
    } else {
        Some(recipe.resume(state).await?)
    };
    let notebooks = recipe.notebooks.clone();
    let (receipt, inserted) = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(receipt) = jobs::retry_receipt(&tx, &parent)? { return Ok((receipt, false)); }
        verify_notebooks(&tx, &recipe.notebooks)?;
        let job = id();
        insert_job(&tx, &job, if file { "extract" } else { "queued" }, &encoded, Some(&parent))?;
        let copied = tx.execute("INSERT INTO source_imports(job_id,batch_id,position,label,input,asset_name)
            SELECT ?1,batch_id,position,label,input,asset_name FROM source_imports WHERE job_id=?2 AND input IS NOT NULL",
            params![job,parent])?;
        if copied != 1 { return Err(jobs::conflict("导入内容已丢弃")); }
        discard_input(&tx, &parent)?;
        let receipt = store::job(&tx, &job)?;
        tx.commit()?;
        Ok((receipt, true))
    }).await?;
    if inserted && let Some(models) = models {
        launch(state, &receipt, &notebooks, &models, ExtractedInput::default());
    }
    Ok(receipt)
}

pub(crate) fn discard_input(db: &Connection, job: &str) -> Result<()> {
    db.execute(
        "UPDATE source_imports SET input=NULL WHERE job_id=?1",
        [job],
    )?;
    Ok(())
}

pub(crate) fn forget_attempt(db: &Connection, job: &str) -> Result<Option<String>> {
    let asset = db.query_row("SELECT asset_name FROM source_imports WHERE job_id=?1 AND input IS NOT NULL AND asset_name IS NOT NULL",
        [job], |r| r.get(0)).optional()?;
    discard_input(db, job)?;
    Ok(asset)
}

pub(crate) fn forget_asset(directory: &std::path::Path, name: &str) {
    if let Ok(asset) = assets::Asset::parse(name) {
        asset.forget(directory);
    }
}

#[derive(Default)]
struct ExtractedInput {
    pages: Option<Vec<store::Page>>,
    geometry: BTreeMap<i64, Value>,
    cells: Vec<store::ImportedCell>,
    image_digest: Option<String>,
    epub: Option<EpubExtraction>,
}

struct EpubExtraction {
    chapters: Vec<epub_chapters::Chapter>,
    digest: String,
}

/// One item's contribution to a run: what to publish, the requested address and
/// where a fetch landed, the media snapshot that belongs to the body, and the
/// staged original when the bytes on disk are the identity.
struct ItemPlan {
    title: String,
    pages: Vec<store::Page>,
    kind: &'static str,
    /// The address stored on the source. For a web item this is the address the
    /// user asked for, which is its identity.
    url: Option<String>,
    /// Where a web fetch actually landed after redirects. Kept beside the
    /// requested address, never substituted for it.
    final_url: Option<String>,
    media: source_library::WebMedia,
    asset: Option<assets::Asset>,
}

/// What one fetched web address is, before anything is published.
/// `requested_url` decides identity and is what a refresh replays; `final_url`
/// is review information; `media` is the caption track or description that
/// belongs to `text`. The portable exchange and the refresh path read the same
/// fields.
struct WebSourceSnapshot {
    title: String,
    text: String,
    requested_url: String,
    final_url: String,
    media: source_library::WebMedia,
}

/// A title for an address that yielded no title of its own.
fn web_title(url: &str) -> String {
    url::Url::parse(url)
        .map(|url| web_label(&url))
        .unwrap_or_else(|_| "网页资料".into())
}

/// Fetches one web item that has not been fetched yet.
///
/// A page becomes text and the run continues. A PDF is different: its pages can
/// only come from the desktop extractor, and its identity has to be the digest
/// of the bytes themselves, so the bytes are staged and the job is parked in
/// `extract` for the file handoff that already exists.
///
/// `None` means this run is finished — either it was cancelled mid-flight, or
/// the job is now waiting for extraction.
async fn fetch_web_item(
    state: &AppState,
    ticket: &jobs::Ticket,
    url: &str,
    title: Option<String>,
) -> Result<Option<WebSourceSnapshot>> {
    if !ticket.phase(state, "fetch", 0, 1).await? {
        return Ok(None);
    }
    let staging = assets::staging_dir(&state.assets)?;
    let fetched = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        // The address is the one this import item named, so the fetch keeps the
        // directed class rather than becoming content.
        providers::fetch_import_body(
            state,
            egress::Directed::UserNamedFetch,
            url,
            &staging,
            assets::MAX_FILE_BYTES as usize,
        ),
    )
    .await
    .map_err(|_| ApiError::provider("网页导入超时，请检查链接后重试"))??;
    match fetched {
        providers::ImportBody::Text(page) => {
            let media = source_library::WebMedia::from_content(&page);
            let title = title
                .or_else(|| {
                    page.title
                        .map(|t| {
                            t.chars()
                                .filter(|c| !c.is_control())
                                .take(500)
                                .collect::<String>()
                        })
                        .filter(|t| !t.trim().is_empty())
                })
                .unwrap_or_else(|| web_title(&page.url));
            let text = page.text;
            let final_url = page.url;
            Ok(Some(WebSourceSnapshot {
                title,
                text,
                requested_url: url.to_owned(),
                final_url,
                media,
            }))
        }
        providers::ImportBody::StagedPdf { name, url: landing } => {
            let title = Some(title.unwrap_or_else(|| web_title(&landing)));
            park_for_extraction(state, ticket, name, url, landing, title).await?;
            Ok(None)
        }
    }
}

/// Hands a fetched PDF to the desktop extractor.
///
/// The staged bytes become this import's asset and the job goes back to the
/// state the file handoff looks for: `queued` plus phase `extract`. That handoff
/// calls `launch` again, and the item is then a web item whose `staged` is set,
/// so its pages come from the handoff rather than from a second fetch.
async fn park_for_extraction(
    state: &AppState,
    ticket: &jobs::Ticket,
    asset: String,
    requested_url: &str,
    landing: String,
    title: Option<String>,
) -> Result<()> {
    let job = ticket.id.clone();
    let ticket = ticket.clone();
    let stored = serde_json::to_string(&Input::Web {
        url: requested_url.to_owned(),
        title,
        staged: Some(asset.clone()),
        final_url: Some(landing),
    })?;
    state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !ticket.check(&tx, "running")? {
                return Ok(());
            }
            tx.execute(
                "UPDATE source_imports SET asset_name=?1,input=?2 WHERE job_id=?3",
                params![asset, stored, job],
            )?;
            tx.execute(
                "UPDATE jobs SET status='queued',phase='extract',updated_at=?1 WHERE id=?2",
                params![now(), job],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await
}

fn launch(
    state: &AppState,
    receipt: &Value,
    notebooks: &[String],
    models: &Arc<Models>,
    extracted: ExtractedInput,
) {
    let state = state.clone();
    let job = receipt["id"].as_str().expect("receipt has id").to_owned();
    let ticket = jobs::Ticket::import(job, notebooks.to_vec());
    let notebooks = notebooks.to_vec();
    let models = Arc::clone(models);
    tokio::spawn(async move {
        if let Err(error) = run(&state, &ticket, notebooks, models, extracted).await {
            let job = ticket.id;
            if let Err(write_error) = state
                .db(move |db| store::set_job(db, &job, "failed", Some(&error.message)))
                .await
            {
                eprintln!("could not record import failure: {write_error}");
            }
        }
    });
}

async fn run(
    state: &AppState,
    ticket: &jobs::Ticket,
    notebooks: Vec<String>,
    models: Arc<Models>,
    extracted: ExtractedInput,
) -> Result<()> {
    let _slot = state
        .job_slots
        .acquire()
        .await
        .map_err(|_| ApiError::internal("后台任务队列不可用"))?;
    if !jobs::claim(state, ticket).await? {
        return Ok(());
    }
    let pending = ticket.clone();
    let input = state
        .db(move |db| {
            if !pending.check(db, "running")? {
                return Ok(None);
            }
            let encoded: String = db.query_row(
                "SELECT input FROM source_imports WHERE job_id=?1",
                [&pending.id],
                |r| r.get(0),
            )?;
            Ok(Some(serde_json::from_str::<Input>(&encoded)?))
        })
        .await?;
    let Some(input) = input else { return Ok(()) };
    let ExtractedInput { pages: file_pages, geometry, cells, image_digest, epub } = extracted;
    let ItemPlan { title, pages, kind, url, final_url, media, asset } = match input {
        Input::Text { title, content } => ItemPlan {
            title,
            pages: one_page(content),
            kind: "text",
            url: None,
            final_url: None,
            media: source_library::WebMedia::default(),
            asset: None,
        },
        Input::Web { url, title, staged, final_url } => match staged {
            // The bytes are already staged, so the pages arrived with the file
            // handoff. Never fetch again here: the identity this run is about to
            // build is the digest of those staged bytes.
            Some(asset) => ItemPlan {
                title: title.unwrap_or_else(|| web_title(&url)),
                pages: file_pages.ok_or_else(|| ApiError::internal("文件解析结果未提交"))?,
                kind: "pdf",
                url: Some(url),
                final_url,
                media: source_library::WebMedia::default(),
                asset: Some(assets::Asset::parse(&asset)?),
            },
            None => match fetch_web_item(state, ticket, &url, title).await? {
                Some(snapshot) => ItemPlan {
                    title: snapshot.title,
                    pages: one_page(snapshot.text),
                    kind: "web",
                    url: Some(snapshot.requested_url),
                    final_url: Some(snapshot.final_url),
                    media: snapshot.media,
                    asset: None,
                },
                None => return Ok(()),
            },
        },
        Input::File { name, asset, title } => {
            let asset = assets::Asset::parse(&asset)?;
            let pages = file_pages.ok_or_else(|| ApiError::internal("文件解析结果未提交"))?;
            ItemPlan {
                title: title.unwrap_or(name),
                pages,
                kind: asset.kind,
                url: None,
                final_url: None,
                media: source_library::WebMedia::default(),
                asset: Some(asset),
            }
        }
        Input::UnreadableFile { .. } => return Err(ApiError::internal("无可处理的文件")),
    };
    let directory = state.assets.clone();
    let image = asset.as_ref().and_then(|asset| asset.image_format().map(|format| (asset, format)));
    let prepared_epub = if let Some(book) = &epub {
        let asset = asset.as_ref().filter(|asset| asset.is_epub())
            .ok_or_else(|| ApiError::validation("只有 EPUB 文件可提交章节和原件摘要"))?
            .clone();
        let digest = book.digest.clone();
        let directory = directory.clone();
        Some(tokio::task::spawn_blocking(move || -> Result<_> {
            let snapshot = asset.snapshot(&directory)?;
            if snapshot.digest != digest {
                return Err(ApiError::validation("EPUB 原件在解析后已改变，请重新导入"));
            }
            let identity = store::SourceIdentity::verified_epub(snapshot.digest.clone())?;
            Ok((identity, snapshot))
        }).await.map_err(|_| ApiError::internal("EPUB 原件校验任务意外中断"))??)
    } else {
        None
    };
    let prepared_image = if let Some((asset, format)) = image {
        validate_image_pages(&pages)?;
        let asset = asset.clone();
        let directory = directory.clone();
        let digest = image_digest.ok_or_else(|| ApiError::validation("缺少图片原件解码记录"))?;
        Some(tokio::task::spawn_blocking(move || -> Result<_> {
            let snapshot = asset.snapshot(&directory)?;
            snapshot.verify_image(format, &digest)?;
            let identity = store::SourceIdentity::verified_image(format, snapshot.digest.clone())?;
            Ok((identity, snapshot))
        }).await.map_err(|_| ApiError::internal("图片校验任务意外中断"))??)
    } else {
        api::validate_pages(&pages)?;
        None
    };
    // The identity and the parse digest are decided before any provider call,
    // so a re-import of the same original that extracted different text is
    // refused without spending a derivation against a body the source does not
    // hold. PDF, image and EPUB originals are identified by bytes; for EPUBs
    // the digest above also binds the chapter spans to the bytes read by the
    // worker.
    let (identity, snapshot) = if let Some((identity, snapshot)) = prepared_image.or(prepared_epub) {
        (identity, Some(snapshot))
    } else { match asset.as_ref() {
        Some(asset) => {
            let snapshot = asset.snapshot(&directory)?;
            let identity = if asset.kind == "pdf" {
                store::SourceIdentity::verified_pdf(snapshot.digest.clone())?
            } else {
                store::SourceIdentity::LegacyContent
            };
            (identity, Some(snapshot))
        }
        None => match url.as_deref() {
            // A fetched web page is identified by the address the user asked
            // for: two addresses that serve the same words stay two sources,
            // and the text hash only marks a version.
            Some(address) if kind == "web" => (store::SourceIdentity::web_url(address)?, None),
            _ => (store::SourceIdentity::LegacyContent, None),
        },
    } };
    let parse = identity_check::parse_key(
        &identity,
        &store::content_version_hash(&kind, &pages)?,
    )?;
    let pending_parse = parse.clone();
    let admission = state
        .db(move |db| identity_check::admission(db, &pending_parse))
        .await?;
    // Derived content may not cross to another extracted body. A divergent
    // duplicate that derives nothing is not refused: it publishes no insight,
    // keeps the saved parse and completes as a no-op (the R3-T14 contract for
    // duplicate imports). A divergent duplicate that would derive something is
    // stopped here, before the first paid call.
    let derives = !models.runs.is_empty() || models.embedding.is_some();
    if derives && let identity_check::Admission::Divergent(stored) = admission {
        return Err(identity_check::version_conflict(&stored));
    }
    let chunks = models
        .embedding
        .as_ref()
        .map(|_| match &epub {
            Some(book) => epub_chapters::chunk_book("", &title, &pages[0].text, &book.chapters),
            None => Ok(retrieval::chunk_pages("", &title, &pages)),
        }).transpose()?;
    let transform_steps = models.runs.len();
    let total = transform_steps
        + chunks
            .as_ref()
            .map_or(0, |chunks| chunks.len().div_ceil(jobs::EMBED_BATCH));
    let generated = if transform_steps == 0 {
        Vec::new()
    } else {
        let content = pages
            .iter()
            .map(|page| page.text.as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        let prompt = insights::prompt_input(&title, &content)?;
        let Some(output) =
            insights::collect(state, ticket, models.runs.clone(), prompt, total).await?
        else {
            return Ok(());
        };
        output
    };
    let embeddings = if let (Some(provider), Some(chunks)) = (&models.embedding, chunks) {
        let Some(vectors) =
            jobs::collect_embeddings(state, ticket, provider, &chunks, transform_steps, total)
                .await?
        else {
            return Ok(());
        };
        Some((providers::fingerprint(provider), chunks, vectors))
    } else {
        None
    };
    if !ticket.phase(state, "publish", total, total).await? {
        return Ok(());
    }
    let ticket = ticket.clone();
    state.db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !ticket.check(&tx, "running")? { return Ok(()); }
            let job = ticket.id;
            let db = &tx;
            let new_id = asset.as_ref().map(|asset| asset.source_id.clone());
            let provenance = (url.clone(), final_url.clone());
            let body = pages
                .iter()
                .map(|page| page.text.as_str())
                .collect::<Vec<_>>()
                .join("\n\n");
            let (source, created) = match epub.as_ref() {
                Some(book) => store::insert_epub_source_with_id(db, None, &title, pages, new_id, identity, &book.chapters)?,
                None => store::insert_library_source_with_id(db, None, &title, kind, pages, url, new_id, identity)?,
            };
            let source_id = source["id"]
                .as_str()
                .ok_or_else(|| ApiError::internal("已保存的资料缺少 ID"))?;
            // Compare-and-swap under the publishing write lock: the row this
            // transaction deduplicated to must still hold the identity and the
            // extracted body the derivation was generated from. A concurrent
            // import that published another parse first is caught here instead
            // of receiving the derivation.
            let stored = identity_check::verify_commit(db, &parse, source_id)?;
            // A deduplicated import may carry a body the workspace already has,
            // or an older one. Only the same generation may write the landing
            // address, the media, the geometry or the derived content, or the
            // saved parse would start describing words it never held.
            let same_body = created || stored.body_hash == parse.body_hash;
            if !same_body && derives {
                return Err(identity_check::version_conflict(&stored));
            }
            if same_body && (provenance.1.is_some() || !media.is_empty()) {
                if let Some(address) = provenance.1.as_deref() {
                    db.execute(
                        "UPDATE sources SET final_url=?1 WHERE id=?2",
                        params![address, source_id],
                    )?;
                }
                media.write(db, source_id, &body)?;
            }
            for notebook in notebooks {
                store::attach_source(db, &notebook, source_id)?;
            }
            // Deduplication links an existing original, it does not reparse
            // it. A different extraction must not relocate saved text. Only
            // fill a previously absent grid for the very same parse.
            if same_body && !geometry.is_empty() && (created || !db.query_row(
                "SELECT EXISTS(SELECT 1 FROM source_page_geometry WHERE source_id=?1)",
                [source_id],
                |row| row.get::<_, bool>(0),
            )?) {
                let pairs = geometry.iter().map(|(page, value)| (*page, value.clone())).collect::<Vec<_>>();
                store::replace_page_geometry(db, source_id, &pairs)?;
            }
            if same_body && !cells.is_empty() {
                store::replace_source_cells(db, source_id, &cells)?;
            }
            // A later extraction of the same original can produce new text.
            // Enrich the canonical source only with data for its saved text.
            if same_body && let Some((fingerprint, staged, vectors)) = embeddings {
                let published = store::source_chunks(db, source_id)?;
                if !staged
                    .iter()
                    .map(|c| (&c.content_hash, c.page, c.ordinal, c.start_char, c.end_char))
                    .eq(published
                        .iter()
                        .map(|c| (&c.content_hash, c.page, c.ordinal, c.start_char, c.end_char)))
                {
                    return Err(jobs::conflict("资料的片段版本不同，无法保存本次导入索引"));
                }
                jobs::insert_embeddings(db, &fingerprint, &published, vectors)?;
            }
            if same_body {
                insights::insert_generated(db, &job, source_id, generated)?;
            }
            discard_input(db, &job)?;
            // Only a newly created source owns an original. A deduplicated import
            // must never overwrite or delete the bytes already committed for the
            // canonical source, so its own staging copy is simply discarded.
            let original = match (asset.as_ref(), snapshot.as_ref()) {
                (Some(asset), Some(snapshot)) if created => Some(asset.publish(&directory, snapshot)?),
                _ => None,
            };
            // Register the generation the derived content was bound to, so a
            // later reader can tell which parse an import published against.
            // `content_adopted` stays false when a duplicate carried a changed
            // extraction this run deliberately did not adopt.
            let result = json!({"source_id":source_id,"created":created,"url":provenance.0,"final_url":provenance.1,
                "identity_key":parse.identity_key,"content_hash":stored.body_hash,"version_id":stored.version_id,
                "content_adopted":same_body}).to_string();
            db.execute("UPDATE jobs SET source_id=?1,status='completed',phase='done',result=?2,updated_at=?3 WHERE id=?4",
                params![source_id,result,now(),job])?;
            tx.commit()?;
            if let Some(original) = original { original.commit(); }
            if let Some(asset) = asset { asset.forget(&directory); }
            Ok(())
        })
        .await?;
    crate::retrieval::lexical_index::after_import(state);
    Ok(())
}

fn one_page(text: String) -> Vec<store::Page> {
    vec![store::Page { page: None, text }]
}

pub(crate) fn validate_image_pages(pages: &[store::Page]) -> Result<()> {
    let [page] = pages else {
        return Err(ApiError::validation("独立图片只能带一个无页码的文字快照"));
    };
    if page.page.is_some() {
        return Err(ApiError::validation("独立图片的文字快照不能带虚构的页码"));
    }
    if page.text.is_empty() {
        return Ok(());
    }
    api::validate_pages(pages)
}
