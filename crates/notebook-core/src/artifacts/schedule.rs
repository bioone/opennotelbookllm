//! Durable admission and dispatch for scheduled Studio document generation.
use super::{
    ARTIFACT_JOB, GenerateOptions, PreparedGeneration, generate_and_publish, generation_provider,
    journal_generation, read_generation,
};
use crate::{
    ApiError, AppState, Result, egress, id, job_steps, jobs, now, providers, required, retrieval,
    store,
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Deserialize, Serialize)]
struct Recipe {
    request_digest: String,
    pin: Pin,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Pin {
    // Captures concrete source, template and provider IDs. Hashes cover their
    // approved contents and destination without storing prompts or credentials.
    options: GenerateOptions,
    input_digest: String,
    provider_digest: String,
}

impl Pin {
    fn provider_id(&self) -> Result<&str> {
        self.options
            .provider_id
            .as_deref()
            .ok_or_else(|| ApiError::internal("定时作品缺少已选模型连接"))
    }

    pub(super) fn verify_inputs(
        &self,
        db: &Connection,
        notebook_id: &str,
    ) -> Result<PreparedGeneration> {
        let prepared = read_generation(db, notebook_id.to_owned(), self.options.clone(), false)?;
        if self.input_digest != input_digest(db, &prepared, &self.options)? {
            return Err(jobs::conflict(
                "计划中的资料、模板或作品版本已变化，请重新安排生成",
            ));
        }
        let provider = store::provider(db, Some(self.provider_id()?))?;
        if self.provider_digest != provider_digest(&provider) {
            return Err(jobs::conflict("计划中的模型连接已变化，请重新安排生成"));
        }
        Ok(prepared)
    }
}

fn provider_digest(provider: &Value) -> String {
    retrieval::hash(
        &json!([
            provider["id"],
            provider["kind"],
            provider["base_url"],
            provider["chat_model"]
        ])
        .to_string(),
    )
}

fn input_digest(
    db: &Connection,
    prepared: &PreparedGeneration,
    options: &GenerateOptions,
) -> Result<String> {
    let source_ids = options
        .source_ids
        .as_deref()
        .filter(|ids| !ids.is_empty())
        .ok_or_else(|| ApiError::internal("定时作品缺少已选资料范围"))?;
    let mut stmt = db.prepare(
        "SELECT ns.chat_revision,s.evidence_revision,s.version_id FROM notebook_sources ns
         JOIN sources s ON s.id=ns.source_id WHERE ns.notebook_id=?1 AND s.id=?2",
    )?;
    let mut sources = Vec::with_capacity(source_ids.len());
    for source_id in source_ids {
        let stamp: (String, String, Option<String>) = stmt
            .query_row(params![prepared.notebook_id, source_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .optional()?
            .ok_or_else(|| jobs::conflict("计划中的资料已从当前笔记本移除"))?;
        sources.push((source_id, stamp));
    }
    // The digest must not depend on database row order: two reads of the same
    // unchanged inputs have to produce the same pin, or a concurrent duplicate
    // request would be refused as a changed plan.
    let mut chunks = prepared
        .chunks
        .iter()
        .map(|chunk| (chunk.id.as_str(), chunk.content_hash.as_str()))
        .collect::<Vec<_>>();
    chunks.sort_unstable();
    Ok(retrieval::hash(&serde_json::to_string(&(
        &prepared.notebook_id,
        &options.kind,
        &options.artifact_id,
        &prepared.base_revision_id,
        &prepared.effective_title,
        &prepared.template,
        crate::notebook_chat::SYSTEM,
        retrieval::hash(&prepared.prompt),
        sources,
        chunks,
    ))?))
}

fn repeat_receipt(
    db: &Connection,
    key: &str,
    notebook_id: &str,
    digest: &str,
) -> Result<Option<Value>> {
    let row = db
        .query_row(
            "SELECT id,kind,notebook_id,recipe FROM jobs WHERE idempotency_key=?1",
            [key],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((job, kind, owner, raw)) = row else {
        return Ok(None);
    };
    if kind != ARTIFACT_JOB
        || owner.as_deref() != Some(notebook_id)
        || !raw
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Recipe>(raw).ok())
            .is_some_and(|recipe| recipe.request_digest == digest)
    {
        return Err(jobs::conflict("这个幂等键已用于不同的生成安排"));
    }
    Ok(Some(store::job(db, &job)?))
}

pub(super) async fn submit(
    State(state): State<AppState>,
    Path(notebook_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>)> {
    let options = GenerateOptions::parse(&body)?;
    let raw_key = required(&body, "idempotency_key", 36)?;
    let key = uuid::Uuid::parse_str(&raw_key)
        .map_err(|_| ApiError::validation("idempotency_key 必须是 UUID"))?
        .to_string();
    let due = job_steps::validate_not_before(Some(required(&body, "not_before", 64)?))?
        .ok_or_else(|| ApiError::validation("缺少计划生成时间"))?;
    enqueue(state, notebook_id, options, key, Some(due)).await
}

pub(super) async fn enqueue(
    state: AppState,
    notebook_id: String,
    options: GenerateOptions,
    key: String,
    due: Option<String>,
) -> Result<(StatusCode, Json<Value>)> {
    // Scheduled calls keep their historical digest. For an immediate task,
    // the retry must not acquire a different identity from a fresh timestamp.
    let request_digest = retrieval::hash(&serde_json::to_string(&(
        &notebook_id, &options, due.as_deref().unwrap_or("immediate"),
    ))?);
    let due = due.unwrap_or_else(now);

    // Repeat lookup comes before provider and source checks so terminal jobs can
    // be retrieved even after the original generation inputs have been changed.
    let (existing, prepared) = {
        let (key, nb, digest) = (key.clone(), notebook_id.clone(), request_digest.clone());
        state
            .db_read(move |db| {
                if let Some(receipt) = repeat_receipt(db, &key, &nb, &digest)? {
                    return Ok((Some(receipt), None));
                }
                Ok((None, Some(read_generation(db, nb, options, true)?)))
            })
            .await?
    };
    if let Some(receipt) = existing {
        return Ok((StatusCode::ACCEPTED, Json(receipt)));
    }
    let prepared = prepared.ok_or_else(|| ApiError::internal("未能准备定时作品"))?;
    let provider = generation_provider(&state, &prepared).await?;
    let provider_id = jobs::resolved_provider_id(&provider)?;

    let receipt = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(receipt) = repeat_receipt(&tx, &key, &notebook_id, &request_digest)? {
            return Ok(receipt);
        }
        let mut options = prepared.options.clone();
        let mut sources = options.source_ids.take().unwrap_or_else(|| {
            prepared.chunks.iter().map(|chunk| chunk.source_id.clone()).collect()
        });
        sources.sort_unstable();
        sources.dedup();
        options.source_ids = Some(sources);
        options.provider_id = Some(provider_id);
        options.transformation_id = prepared.template.as_ref().map(|template| template.id.clone());
        let pin = Pin {
            input_digest: input_digest(&tx, &prepared, &options)?,
            provider_digest: provider_digest(&provider),
            options,
        };
        pin.verify_inputs(&tx, &notebook_id)?;
        let job_id = id();
        let timestamp = now();
        tx.execute(
            "INSERT INTO jobs(id,kind,status,phase,notebook_id,created_at,updated_at,progress_done,progress_total,
                              recipe,scope,idempotency_key,not_before,resumable,remote_state)
             VALUES(?1,?2,'queued','scheduled',?3,?4,?4,0,2,?5,?6,?7,?8,0,'none')",
            params![job_id, ARTIFACT_JOB, notebook_id, timestamp,
                serde_json::to_string(&Recipe { request_digest, pin: pin.clone() })?,
                pin.input_digest, key, due],
        )?;
        job_steps::emit_event(&tx, &job_id, None, "job_scheduled",
            &json!({"not_before": due, "artifact_kind": pin.options.kind, "title": prepared.effective_title}))?;
        let receipt = store::job(&tx, &job_id)?;
        tx.commit()?;
        Ok(receipt)
    }).await?;
    Ok((StatusCode::ACCEPTED, Json(receipt)))
}

pub(crate) async fn run_scheduled_generation(state: AppState, job_id: String) -> Result<()> {
    let prepared = claim(&state, &job_id).await;
    match prepared {
        Ok(Some((prepared, provider, step, pin))) => {
            // The shared generation path records terminal outcomes transactionally.
            let _ = generate_and_publish(&state, prepared, provider, job_id, step, Some(pin)).await;
        }
        Ok(None) => {}
        Err(error) => fail_preflight(&state, job_id, error).await?,
    }
    Ok(())
}

async fn claim(
    state: &AppState,
    job_id: &str,
) -> Result<Option<(PreparedGeneration, providers::ProviderSnapshot, String, Pin)>> {
    let jid = job_id.to_owned();
    let ready = state
        .db_read(move |db| {
            Ok(db
                .query_row(
                    "SELECT notebook_id,recipe FROM jobs WHERE id=?1 AND kind=?2
             AND status='queued' AND phase='scheduled' AND not_before<=?3",
                    params![jid, ARTIFACT_JOB, now()],
                    |row| {
                        Ok((
                            row.get::<_, Option<String>>(0)?,
                            row.get::<_, Option<String>>(1)?,
                        ))
                    },
                )
                .optional()?)
        })
        .await?;
    let Some((notebook_id, recipe)) = ready else {
        return Ok(None);
    };
    let notebook_id = notebook_id.ok_or_else(|| ApiError::missing("计划所属笔记本"))?;
    let Recipe { pin, .. } = serde_json::from_str(
        recipe
            .as_deref()
            .ok_or_else(|| ApiError::internal("定时作品参数缺失"))?,
    )?;
    let provider = providers::snapshot(state, Some(pin.provider_id()?.to_owned())).await?;
    if provider_digest(&provider) != pin.provider_digest {
        return Err(jobs::conflict("计划中的模型连接已变化，请重新安排生成"));
    }
    let jid = job_id.to_owned();
    state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let timestamp = now();
        if tx.execute(
            "UPDATE jobs SET status='running',phase='provider',progress_done=1,updated_at=?1
             WHERE id=?2 AND kind=?3 AND notebook_id=?4 AND status='queued' AND phase='scheduled' AND not_before<=?1",
            params![timestamp, jid, ARTIFACT_JOB, notebook_id],
        )? == 0 {
            return Ok(None);
        }
        let prepared = pin.verify_inputs(&tx, &notebook_id)?;
        egress::check_egress(&tx, egress::Channel::Chat, provider["base_url"].as_str().unwrap_or_default())?;
        job_steps::emit_event(&tx, &jid, None, "schedule_due", &json!({"due_at": timestamp}))?;
        job_steps::emit_event(&tx, &jid, None, "job_claimed", &json!({}))?;
        let step = journal_generation(&tx, &jid, &pin.input_digest)?;
        tx.commit()?;
        Ok(Some((prepared, provider, step, pin)))
    }).await
}

async fn fail_preflight(state: &AppState, job_id: String, error: ApiError) -> Result<()> {
    state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let timestamp = now();
            if tx.execute(
                "UPDATE jobs SET status='failed',phase='prepare',error=?1,updated_at=?2
             WHERE id=?3 AND kind=?4 AND status='queued' AND phase='scheduled' AND not_before<=?2",
                params![error.message, timestamp, job_id, ARTIFACT_JOB],
            )? != 0
            {
                job_steps::emit_event(
                    &tx,
                    &job_id,
                    None,
                    "job_failed",
                    &json!({"phase":"prepare", "error":error.message}),
                )?;
            }
            tx.commit()?;
            Ok(())
        })
        .await
}

pub(super) async fn wait_until_stopped(state: &AppState, job_id: &str) -> Result<()> {
    let mut revisions = state.job_cancellations.subscribe();
    loop {
        let jid = job_id.to_owned();
        if !state
            .db_read(move |db| Ok(store::job(db, &jid)?["status"] == "running"))
            .await?
        {
            return Ok(());
        }
        revisions
            .changed()
            .await
            .map_err(|_| ApiError::internal("作品生成任务已关闭"))?;
    }
}

pub(super) fn uncertain_provider_result(error: &ApiError) -> bool {
    // Buffered chat uses the same provider code for transport errors and for
    // definitive HTTP responses. Its two transport messages identify the
    // failures for which a remote request might still have been processed.
    error.code == "provider_timeout"
        || (error.code == "provider"
            && (error.message.starts_with("无法连接模型服务")
                || error.message.starts_with("读取远端响应时连接中断")))
}
