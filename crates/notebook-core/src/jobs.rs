//! Persistent receipts for source work. Only an explicit submission can start paid work.
use crate::{
    ApiError, AppState, Result, egress, id, insights, now, optional_text, providers, required,
    source_imports, source_library, store,
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::StatusCode,
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::oneshot;

mod speech;
pub(crate) use speech::fail_podcast;

type Accepted = (StatusCode, Json<Value>);

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sources/{id}/embed", post(start_embed))
        .route(
            "/api/sources/{id}/reprocess",
            get(latest_refresh).post(start_refresh),
        )
        .route("/api/jobs/{id}", get(detail))
        .route("/api/jobs/activity", get(activity))
        .route("/api/jobs/{id}/cancel", post(cancel))
        .route("/api/jobs/{id}/retry", post(retry))
}

async fn activity(State(state): State<AppState>) -> Result<Json<Value>> {
    let active: bool = state
        .db_read(|db| {
            Ok(db.query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM jobs WHERE status IN ('queued','running')
                    AND NOT (status='queued' AND phase='scheduled' AND not_before IS NOT NULL
                             AND kind IN (?1,?2))
                 )",
                params![crate::job_steps::DIGEST_JOB, crate::artifacts::ARTIFACT_JOB],
                |row| row.get(0),
            )?)
        })
        .await?;
    Ok(Json(json!({"active":active})))
}

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "ALTER TABLE jobs ADD COLUMN phase TEXT NOT NULL DEFAULT 'legacy';
         ALTER TABLE jobs ADD COLUMN progress_done INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE jobs ADD COLUMN progress_total INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE jobs ADD COLUMN recipe TEXT;
         ALTER TABLE jobs ADD COLUMN scope TEXT;
         ALTER TABLE jobs ADD COLUMN result TEXT;
         ALTER TABLE jobs ADD COLUMN retry_of TEXT REFERENCES jobs(id);
         CREATE UNIQUE INDEX idx_jobs_retry ON jobs(retry_of) WHERE retry_of IS NOT NULL;
         CREATE INDEX idx_jobs_source ON jobs(source_id,kind);
         UPDATE schema_meta SET version=8;",
    )?;
    Ok(())
}

pub(crate) fn conflict(message: &str) -> ApiError {
    ApiError {
        status: StatusCode::CONFLICT,
        code: "conflict",
        message: message.into(),
    }
}

#[derive(Clone)]
struct Target {
    source_id: String,
    notebook_id: Option<String>,
}

impl Target {
    fn scope(&self, db: &Connection) -> Result<String> {
        let (hash, revision, link): (String, String, Option<String>) = db
            .query_row(
                "SELECT s.content_hash,s.evidence_revision,ns.chat_revision FROM sources s
             LEFT JOIN notebook_sources ns ON ns.source_id=s.id AND ns.notebook_id=?2
             WHERE s.id=?1 AND s.status='ready'",
                params![self.source_id, self.notebook_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?
            .ok_or_else(|| ApiError::missing("可用资料"))?;
        if self.notebook_id.is_some() && link.is_none() {
            return Err(ApiError::missing("当前笔记本中的资料"));
        }
        Ok(json!([hash, revision, link]).to_string())
    }

    fn verify(&self, db: &Connection, scope: &str) -> Result<()> {
        if self.scope(db)? != scope {
            return Err(conflict("资料正文、标题或关联已变化，请重新提交任务"));
        }
        Ok(())
    }
}

// Persist only resolved IDs and options, never provider snapshots or request bodies.
#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Recipe {
    Embed {
        provider_id: Option<String>,
    },
    Insight {
        template_ids: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_id: Option<String>,
        provider_ids: Vec<String>,
    },
    Refresh,
    /// G22. Reads the title and the start of the body and writes proposals;
    /// source-global like a refresh, because a label is not a notebook's.
    Classify {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_id: Option<String>,
    },
}

enum Work {
    Embed(providers::ProviderSnapshot),
    Insight(insights::Runs),
    Refresh(source_library::WebRevision),
    Classify(providers::ProviderSnapshot),
}

impl Recipe {
    fn kind(&self) -> &'static str {
        match self {
            Self::Embed { .. } => "embed",
            Self::Insight { .. } => "insight",
            Self::Refresh => "refresh",
            Self::Classify { .. } => "classify",
        }
    }

    async fn prepare(&mut self, state: &AppState, target: &Target) -> Result<Work> {
        match self {
            Self::Embed { provider_id } => {
                let provider = providers::snapshot(state, provider_id.clone()).await?;
                check_embedding_model(&provider)?;
                *provider_id = Some(resolved_provider_id(&provider)?);
                Ok(Work::Embed(provider))
            }
            Self::Insight {
                template_ids,
                provider_id,
                provider_ids,
            } => {
                let runs = insights::prepare(
                    state,
                    template_ids.clone(),
                    provider_id.take(),
                    provider_ids,
                )
                .await?;
                *provider_ids = runs
                    .iter()
                    .map(|(_, provider)| resolved_provider_id(provider))
                    .collect::<Result<_>>()?;
                Ok(Work::Insight(runs))
            }
            Self::Refresh => {
                let source = target.source_id.clone();
                state
                    .db(move |db| source_library::web_revision(db, &source))
                    .await
                    .map(Work::Refresh)
            }
            Self::Classify { provider_id } => {
                let provider = providers::snapshot(state, provider_id.clone()).await?;
                // Refused before a receipt exists, so a policy that forbids the
                // departure cannot leave a failed job behind for every attempt.
                // The same decision is taken again in the worker, immediately
                // before the request is built.
                crate::source_tags::check_destination(state, &provider).await?;
                *provider_id = Some(resolved_provider_id(&provider)?);
                Ok(Work::Classify(provider))
            }
        }
    }
}

pub(crate) fn resolved_provider_id(provider: &providers::ProviderSnapshot) -> Result<String> {
    provider["id"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| ApiError::internal("任务的模型连接缺少 ID"))
}

pub(crate) fn check_embedding_model(provider: &providers::ProviderSnapshot) -> Result<()> {
    if provider["embedding_model"]
        .as_str()
        .is_none_or(|m| m.trim().is_empty())
    {
        return Err(ApiError::validation("请先为模型服务配置 embedding 模型"));
    }
    if provider["kind"] == "anthropic" {
        return Err(ApiError::validation(
            "Anthropic 不提供此 embedding 接口，请选择 OpenAI 兼容、Gemini 或 Ollama",
        ));
    }
    Ok(())
}

pub(crate) async fn submit_insight(
    state: AppState,
    notebook_id: String,
    source_id: String,
    template_ids: Vec<String>,
    provider_id: Option<String>,
) -> Result<Accepted> {
    let target = Target {
        source_id,
        notebook_id: Some(notebook_id),
    };
    let recipe = Recipe::Insight {
        template_ids,
        provider_id,
        provider_ids: Vec::new(),
    };
    submit(state, Submission::New(target, recipe)).await
}

async fn start_embed(
    State(state): State<AppState>,
    Path(source_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Accepted> {
    let target = Target {
        source_id,
        notebook_id: Some(required(&body, "notebook_id", 100)?),
    };
    let recipe = Recipe::Embed {
        provider_id: optional_text(&body, "provider_id", 100)?,
    };
    submit(state, Submission::New(target, recipe)).await
}

async fn start_refresh(
    State(state): State<AppState>,
    Path(source_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Accepted> {
    if !body.as_object().is_some_and(serde_json::Map::is_empty) {
        return Err(ApiError::validation("重新处理只使用已保存链接，不接受参数"));
    }
    let target = Target {
        source_id,
        notebook_id: None,
    };
    submit(state, Submission::New(target, Recipe::Refresh)).await
}

/// One classification of one source. The label belongs to the source itself,
/// so no notebook scope is recorded and the evidence revision alone guards it.
pub(crate) async fn submit_classify(
    state: AppState,
    source_id: String,
    provider_id: Option<String>,
) -> Result<Accepted> {
    let target = Target {
        source_id,
        notebook_id: None,
    };
    submit(state, Submission::New(target, Recipe::Classify { provider_id })).await
}

async fn latest_refresh(
    State(state): State<AppState>,
    Path(source_id): Path<String>,
) -> Result<Json<Option<Value>>> {
    Ok(Json(
        state
            .db(move |db| {
                source_library::web_revision(db, &source_id)?;
                let job_id: Option<String> = db.query_row(
            "SELECT id FROM jobs WHERE source_id=?1 AND kind='refresh' ORDER BY rowid DESC LIMIT 1",
            [&source_id], |row| row.get(0),
        ).optional()?;
                job_id.map(|id| store::job(db, &id)).transpose()
            })
            .await?,
    ))
}

async fn detail(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    Ok(Json(state.db(move |db| store::job(db, &id)).await?))
}

async fn cancel(State(state): State<AppState>, Path(id): Path<String>) -> Result<Json<Value>> {
    let directory = state.assets.clone();
    let ask_updates = state.ask_updates.clone();
    let cancellations = state.job_cancellations.clone();
    Ok(Json(
        state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if crate::studio_jobs::cancel(&tx, &id)? {
                    let receipt = store::job(&tx, &id)?;
                    tx.commit()?;
                    cancellations.send_replace(());
                    return Ok(receipt);
                }
                let changed = tx.execute(
                    "UPDATE jobs SET status='cancelled',updated_at=?1 WHERE id=?2 AND (
            status IN ('queued','running') OR (kind='source_import' AND status='failed' AND
            EXISTS(SELECT 1 FROM source_imports WHERE job_id=?2 AND input IS NOT NULL)))",
                    params![now(), id],
                )?;
                let asset = if changed != 0 {
                    crate::research_reports::cancel_job(&tx, &id)?;
                    tx.execute("DELETE FROM index_work WHERE job_id=?1", [&id])?;
                    tx.execute(
                        "UPDATE workflow_steps SET state='cancelled', updated_at=?1 WHERE job_id=?2 AND state IN ('pending','running')",
                        params![now(), id],
                    )?;
                    crate::job_steps::emit_event(&tx, &id, None, "job_cancelled", &json!({}))?;
                    source_imports::forget_attempt(&tx, &id)?
                } else {
                    None
                };
                let receipt = store::job(&tx, &id)?;
                tx.commit()?;
                if changed != 0 {
                    cancellations.send_replace(());
                }
                if changed != 0 && receipt["kind"] == "ask" {
                    ask_updates.send_replace(());
                }
                if let Some(asset) = asset {
                    source_imports::forget_asset(&directory, &asset);
                }
                Ok(receipt)
            })
            .await?,
    ))
}

async fn retry(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Accepted> {
    if !body.as_object().is_some_and(serde_json::Map::is_empty) {
        return Err(ApiError::validation("重试使用已保存的任务选项，不接受参数"));
    }
    let previous = id.clone();
    let job = state.db(move |db| store::job(db, &previous)).await?;
    match job["kind"].as_str() {
        Some("source_import") => return source_imports::retry(state, id).await,
        Some("index_rebuild") => return crate::index_rebuild::retry(state, id).await,
        Some(crate::podcast::SPEECH_JOB) => return crate::podcast::retry(state, job).await,
        _ => {}
    }
    submit(state, Submission::Retry(id)).await
}

enum Submission {
    New(Target, Recipe),
    Retry(String),
}

pub(crate) fn retry_receipt(db: &Connection, parent: &str) -> Result<Option<Value>> {
    let child: Option<String> = db
        .query_row("SELECT id FROM jobs WHERE retry_of=?1", [parent], |row| {
            row.get(0)
        })
        .optional()?;
    child.map(|id| store::job(db, &id)).transpose()
}

fn retry_input(db: &Connection, parent: &str) -> Result<(Target, Recipe, String)> {
    let job = store::job(db, parent)?;
    if job["retryable"] != true {
        return Err(conflict(
            "只有仍有原资料和任务参数的失败任务可重试；也可以重新提交",
        ));
    }
    let (recipe, scope): (String, String) = db.query_row(
        "SELECT recipe,scope FROM jobs WHERE id=?1",
        [parent],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let target = Target {
        source_id: job["source_id"]
            .as_str()
            .ok_or_else(|| ApiError::missing("资料"))?
            .to_owned(),
        notebook_id: job["notebook_id"].as_str().map(str::to_owned),
    };
    target.verify(db, &scope)?;
    Ok((target, serde_json::from_str(&recipe)?, scope))
}

async fn submit(state: AppState, submission: Submission) -> Result<Accepted> {
    let (sender, receiver) = oneshot::channel();
    // A single detached owner takes care of admission and execution, including
    // when the caller's HTTP task disappears while spawn_blocking commits.
    tokio::spawn(async move {
        let (receipt, work) = match admit(&state, submission).await {
            Ok(admitted) => admitted,
            Err(error) => {
                let _ = sender.send(Err(error));
                return;
            }
        };
        let _ = sender.send(Ok(receipt));
        let Some((ticket, work)) = work else { return };
        if let Err(error) = execute(&state, &ticket, work).await {
            let job_id = ticket.id;
            if let Err(write_error) = state
                .db(move |db| store::set_job(db, &job_id, "failed", Some(&error.message)))
                .await
            {
                eprintln!("could not record background job failure: {write_error}");
            }
        }
    });
    let receipt = receiver
        .await
        .map_err(|_| ApiError::internal("后台任务在入队时中断"))??;
    Ok((StatusCode::ACCEPTED, Json(receipt)))
}

async fn admit(
    state: &AppState,
    submission: Submission,
) -> Result<(Value, Option<(Ticket, Work)>)> {
    let (target, mut recipe, scope, retry_of) = match submission {
        Submission::New(target, recipe) => {
            let selected = target.clone();
            let scope = state.db(move |db| selected.scope(db)).await?;
            (target, recipe, scope, None)
        }
        Submission::Retry(parent) => {
            let from = parent.clone();
            let (receipt, input) = state
                .db(move |db| {
                    if let Some(receipt) = retry_receipt(db, &from)? {
                        return Ok((Some(receipt), None));
                    }
                    Ok((None, Some(retry_input(db, &from)?)))
                })
                .await?;
            if let Some(receipt) = receipt {
                return Ok((receipt, None));
            }
            let (target, recipe, scope) =
                input.ok_or_else(|| ApiError::internal("任务重试参数缺失"))?;
            (target, recipe, scope, Some(parent))
        }
    };
    let work = recipe.prepare(state, &target).await?;
    let ticket = Ticket {
        id: id(),
        guard: Guard::Source(target, scope),
    };
    let pending = ticket.clone();
    let (receipt, inserted) = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(parent) = &retry_of && let Some(receipt) = retry_receipt(&tx, parent)? {
            return Ok((receipt, false));
        }
        let Guard::Source(ref target, ref scope) = pending.guard else { unreachable!() };
        target.verify(&tx, scope)?;
        let kind = recipe.kind();
        let active: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM jobs WHERE source_id=?1 AND kind=?2 AND status IN ('queued','running'))",
            params![target.source_id,kind], |row| row.get(0),
        )?;
        if active { return Err(conflict("这份资料已有进行中的同类任务")); }
        tx.execute(
            "INSERT INTO jobs(id,kind,status,phase,source_id,notebook_id,created_at,updated_at,recipe,scope,retry_of)
             VALUES(?1,?2,'queued','queued',?3,?4,?5,?5,?6,?7,?8)",
            params![pending.id,kind,target.source_id,target.notebook_id,now(),serde_json::to_string(&recipe)?,scope,retry_of],
        )?;
        let receipt = store::job(&tx, &pending.id)?;
        tx.commit()?;
        Ok((receipt, true))
    }).await?;
    Ok((receipt, inserted.then_some((ticket, work))))
}

#[derive(Clone)]
pub(crate) struct Ticket {
    pub(crate) id: String,
    guard: Guard,
}

#[derive(Clone)]
enum Guard {
    Source(Target, String),
    Import(Vec<String>),
    Index,
    Ask(std::collections::BTreeSet<String>),
    Podcast { notebook: String, episode: String },
}

impl Ticket {
    pub(crate) fn podcast(id: String, notebook: String, episode: String) -> Self {
        Self { id, guard: Guard::Podcast { notebook, episode } }
    }

    pub(crate) fn ask(id: String, notebooks: std::collections::BTreeSet<String>) -> Self {
        Self {
            id,
            guard: Guard::Ask(notebooks),
        }
    }
    pub(crate) fn index(id: String) -> Self {
        Self {
            id,
            guard: Guard::Index,
        }
    }
    pub(crate) fn import(id: String, notebooks: Vec<String>) -> Self {
        Self {
            id,
            guard: Guard::Import(notebooks),
        }
    }

    fn source(&self) -> &Target {
        let Guard::Source(ref target, _) = self.guard else {
            unreachable!()
        };
        target
    }

    pub(crate) fn check(&self, db: &Connection, status: &str) -> Result<bool> {
        if store::job(db, &self.id)?["status"] != status {
            return Ok(false);
        }
        match &self.guard {
            Guard::Source(target, scope) => target.verify(db, scope)?,
            Guard::Import(notebooks) => source_imports::verify_notebooks(db, notebooks)?,
            Guard::Index => {}
            Guard::Ask(notebooks) => {
                crate::library_search::checked_scope(db, notebooks)?;
            }
            Guard::Podcast { notebook, episode } => {
                crate::podcast::verify_episode(db, notebook, episode)?;
            }
        }
        Ok(true)
    }

    pub(crate) async fn phase(
        &self,
        state: &AppState,
        phase: &'static str,
        done: usize,
        total: usize,
    ) -> Result<bool> {
        let task = self.clone();
        state.db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !task.check(&tx, "running")? { return Ok(false); }
            tx.execute("UPDATE jobs SET phase=?1,progress_done=?2,progress_total=?3,updated_at=?4 WHERE id=?5", params![phase,done as i64,total as i64,now(),task.id])?;
            tx.commit()?;
            Ok(true)
        }).await
    }

    pub(crate) async fn publish<F>(&self, state: &AppState, publish: F) -> Result<()>
    where
        F: FnOnce(&Connection) -> Result<Option<Value>> + Send + 'static,
    {
        let task = self.clone();
        state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if !task.check(&tx, "running")? {
                    return Ok(());
                }
                let mut result = publish(&tx)?;
                if let Guard::Podcast { episode, .. } = &task.guard {
                    speech::complete(&tx, &task.id, episode, result.as_mut())?;
                }
                let result = result.map(|value| value.to_string());
                tx.execute(
                    "UPDATE jobs SET status='completed',phase='done',result=?1,updated_at=?2 WHERE id=?3",
                    params![result, now(), task.id],
                )?;
                tx.commit()?;
                Ok(())
            })
            .await
    }
}

async fn execute(state: &AppState, ticket: &Ticket, work: Work) -> Result<()> {
    let _slot = state
        .job_slots
        .acquire()
        .await
        .map_err(|_| ApiError::internal("后台任务队列不可用"))?;
    if !claim(state, ticket).await? {
        return Ok(());
    }
    match work {
        Work::Embed(provider) => run_embedding(state, ticket, &provider).await,
        Work::Insight(runs) => {
            insights::generate(
                state,
                ticket,
                ticket
                    .source()
                    .notebook_id
                    .as_deref()
                    .ok_or_else(|| ApiError::missing("笔记本"))?,
                &ticket.source().source_id,
                runs,
            )
            .await
        }
        Work::Refresh(expected) => {
            // The address is the one stored with the source the user asked to
            // refresh, which is their own earlier naming act, not the
            // application's own choice. The fetch keeps the whole page answer:
            // the media snapshot travels with the body it belongs to.
            run_refresh(state, ticket, expected, |url| async move {
                providers::fetch_web_source(state, egress::Directed::UserNamedFetch, &url).await
            })
            .await
        }
        Work::Classify(provider) => {
            let source_id = ticket.source().source_id.clone();
            crate::source_tags::run(state, ticket, &source_id, &provider).await
        }
    }
}

pub(crate) async fn claim(state: &AppState, ticket: &Ticket) -> Result<bool> {
    let task = ticket.clone();
    state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !task.check(&tx, "queued")? {
                return Ok(false);
            }
            tx.execute(
                "UPDATE jobs SET status='running',phase='prepare',updated_at=?1 WHERE id=?2",
                params![now(), task.id],
            )?;
            if let Guard::Podcast { episode, .. } = &task.guard {
                speech::begin(&tx, &task.id, episode)?;
            }
            tx.commit()?;
            Ok(true)
        })
        .await
}

async fn run_embedding(
    state: &AppState,
    ticket: &Ticket,
    provider: &providers::ProviderSnapshot,
) -> Result<()> {
    let task = ticket.clone();
    let chunks = state
        .db(move |db| {
            if !task.check(db, "running")? {
                return Ok(Vec::new());
            }
            let chunks = store::source_chunks(db, &task.source().source_id)?;
            if chunks.is_empty() {
                return Err(ApiError::validation("这份资料没有可建立索引的正文"));
            }
            Ok(chunks)
        })
        .await?;
    if chunks.is_empty() {
        return Ok(());
    }
    let total = chunks.len().div_ceil(EMBED_BATCH);
    let Some(embeddings) = collect_embeddings(state, ticket, provider, &chunks, 0, total).await?
    else {
        return Ok(());
    };
    if !ticket.phase(state, "publish", total, total).await? {
        return Ok(());
    }
    let fingerprint = providers::fingerprint(provider);
    ticket
        .publish(state, move |db| {
            insert_embeddings(db, &fingerprint, &chunks, embeddings)?;
            Ok(None)
        })
        .await
}

pub(crate) const EMBED_BATCH: usize = 16;
pub(crate) async fn collect_embeddings(
    state: &AppState,
    ticket: &Ticket,
    provider: &providers::ProviderSnapshot,
    chunks: &[crate::retrieval::Chunk],
    offset: usize,
    total: usize,
) -> Result<Option<Vec<Vec<f64>>>> {
    let mut embeddings = Vec::with_capacity(chunks.len());
    let mut dimension = None;
    for (done, batch) in chunks.chunks(EMBED_BATCH).enumerate() {
        let texts = batch.iter().map(|c| c.content.clone()).collect::<Vec<_>>();
        if !ticket
            .phase(state, "provider", done + offset, total)
            .await?
        {
            return Ok(None);
        }
        let step_key = format!("embed_batch_{}", done + offset);
        let digest = crate::retrieval::hash(&serde_json::to_string(&texts)?);
        let step_id = {
            let jid = ticket.id.clone();
            let sk = step_key.clone();
            let dg = digest.clone();
            state
                .db(move |db| {
                    crate::job_steps::begin_step(
                        db,
                        &jid,
                        &sk,
                        crate::job_steps::StepKind::RemoteUnknown,
                        &dg,
                        None,
                    )
                })
                .await?
        };
        let vectors = match providers::embed(state, provider, &texts).await {
            Ok(v) => {
                if let Some(sid) = step_id {
                    let jid = ticket.id.clone();
                    let sk = step_key.clone();
                    let count = v.len();
                    let _ = state
                        .db(move |db| {
                            crate::job_steps::complete_step(
                                db,
                                &sid,
                                &jid,
                                &sk,
                                &json!({ "vectors": count }),
                            )
                        })
                        .await;
                }
                v
            }
            Err(err) => {
                if let Some(sid) = step_id {
                    let jid = ticket.id.clone();
                    let sk = step_key.clone();
                    let msg = err.message.clone();
                    let _ = state
                        .db(move |db| crate::job_steps::fail_step(db, &sid, &jid, &sk, &msg))
                        .await;
                }
                return Err(err);
            }
        };
        for vector in vectors {
            if dimension.is_some_and(|d| d != vector.len()) {
                return Err(ApiError::provider(
                    "embedding 服务在同一任务中返回不同向量维度",
                ));
            }
            dimension = Some(vector.len());
            embeddings.push(vector);
        }
    }
    Ok(Some(embeddings))
}

pub(crate) fn insert_embeddings(
    db: &Connection,
    fingerprint: &str,
    chunks: &[crate::retrieval::Chunk],
    vectors: Vec<Vec<f64>>,
) -> Result<()> {
    if chunks.len() != vectors.len() {
        return Err(ApiError::internal("资料片段和向量数量不一致"));
    }
    let mut insert = db.prepare("INSERT INTO embeddings(chunk_id,fingerprint,dimensions,vector) VALUES(?1,?2,?3,?4) ON CONFLICT(chunk_id,fingerprint) DO UPDATE SET dimensions=excluded.dimensions,vector=excluded.vector")?;
    for (chunk, vector) in chunks.iter().zip(vectors) {
        insert.execute(params![
            chunk.id,
            fingerprint,
            vector.len() as i64,
            crate::retrieval::encode_vector(&vector)?
        ])?;
    }
    Ok(())
}

async fn run_refresh<F, Fut>(
    state: &AppState,
    ticket: &Ticket,
    expected: source_library::WebRevision,
    fetch: F,
) -> Result<()>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<providers::WebContent>>,
{
    if !ticket.phase(state, "fetch", 0, 1).await? {
        return Ok(());
    }
    // Public-only fetch, no model or app credentials. A failure leaves the stored
    // version untouched: the previous text, its media and its URL stay readable.
    let fetched = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        fetch(expected.url.clone()),
    )
    .await
    .map_err(|_| ApiError::provider("网页刷新超时；原资料未改动"))??;
    if !ticket.phase(state, "publish", 1, 1).await? {
        return Ok(());
    }
    let media = source_library::WebMedia::from_content(&fetched);
    let snapshot = source_library::WebSnapshot {
        text: fetched.text,
        final_url: Some(fetched.url),
        media,
    };
    let source_id = ticket.source().source_id.clone();
    ticket
        .publish(state, move |db| {
            let changed = source_library::apply_web_snapshot(db, &source_id, &expected, snapshot)?;
            Ok(Some(json!({ "changed": changed })))
        })
        .await
}

// Exercise the worker's real admission, claim and publication with loopback
// fixtures. This helper is not present in the production executable.
#[cfg(test)]
pub(crate) async fn fixture_refresh<F, Fut>(
    state: &AppState,
    source_id: String,
    fetch: F,
) -> Result<Value>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Result<providers::WebContent>>,
{
    let target = Target {
        source_id,
        notebook_id: None,
    };
    let (_, work) = admit(state, Submission::New(target, Recipe::Refresh)).await?;
    let Some((ticket, Work::Refresh(expected))) = work else {
        unreachable!("new refresh must have a worker")
    };
    if claim(state, &ticket).await? {
        run_refresh(state, &ticket, expected, fetch).await?;
    }
    state.db(move |db| store::job(db, &ticket.id)).await
}
