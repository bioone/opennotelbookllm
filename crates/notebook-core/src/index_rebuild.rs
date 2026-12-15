//! Full-library indexing, with a durable worklist and one atomic commit per record.
use crate::{ApiError, AppState, Result, id, jobs, now, providers, record_index, store};
use axum::{Json, Router, extract::State, http::StatusCode, routing::get};
use record_index::{Kind, SOURCE_REVISION};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::oneshot;

type Accepted = (StatusCode, Json<Value>);
const JOB_KIND: &str = "index_rebuild";

pub(crate) fn routes() -> Router<AppState> {
    Router::new().route("/api/search/index", get(latest).post(start))
}

async fn latest(State(state): State<AppState>) -> Result<Json<Value>> {
    let building = state
        .lexical_build
        .load(std::sync::atomic::Ordering::Acquire);
    state
        .db(move |db| {
            let id: Option<String> = db
                .query_row(
                    "SELECT id FROM jobs WHERE kind=?1 ORDER BY rowid DESC LIMIT 1",
                    [JOB_KIND],
                    |row| row.get(0),
                )
                .optional()?;
            let job = id.map(|id| store::job(db, &id)).transpose()?;
            let lexical = crate::retrieval::lexical_index::status(db, building)?;
            Ok(json!({"job": job, "lexical": lexical}))
        })
        .await
        .map(Json)
}

async fn start(State(state): State<AppState>, Json(body): Json<Value>) -> Result<Accepted> {
    if body.as_object().is_some_and(serde_json::Map::is_empty) {
        return submit(state, None).await;
    }
    if body.as_object().is_some_and(|fields| {
        fields.len() == 1 && fields.get("lexical").and_then(Value::as_str) == Some("cancel")
    }) {
        let building = state
            .lexical_build
            .load(std::sync::atomic::Ordering::Acquire);
        let cancelled = state
            .db(move |db| crate::retrieval::lexical_index::cancel(db, building))
            .await?;
        return Ok((StatusCode::OK, Json(cancelled)));
    }
    Err(ApiError::validation(
        "全量重建只使用当前默认向量模型，不接受参数",
    ))
}

pub(crate) async fn retry(state: AppState, id: String) -> Result<Accepted> {
    submit(state, Some(id)).await
}

#[derive(Serialize, Deserialize)]
struct Recipe {
    provider_id: String,
    fingerprint: String,
}

async fn submit(state: AppState, parent: Option<String>) -> Result<Accepted> {
    // Own admission and execution together even if the IPC caller disconnects.
    let (send, receive) = oneshot::channel();
    tokio::spawn(async move {
        match admit(&state, parent).await {
            Ok((receipt, work)) => {
                let _ = send.send(Ok(receipt));
                if let Some((ticket, provider)) = work
                    && let Err(error) = run(&state, &ticket, &provider).await
                {
                    let id = ticket.id;
                    if let Err(write_error) = state
                        .db(move |db| store::set_job(db, &id, "failed", Some(&error.message)))
                        .await
                    {
                        eprintln!("could not record index job failure: {write_error}");
                    }
                }
            }
            Err(error) => {
                let _ = send.send(Err(error));
            }
        }
    });
    Ok((
        StatusCode::ACCEPTED,
        Json(
            receive
                .await
                .map_err(|_| ApiError::internal("重建任务入队中断"))??,
        ),
    ))
}

async fn admit(
    state: &AppState,
    parent: Option<String>,
) -> Result<(Value, Option<(jobs::Ticket, providers::ProviderSnapshot)>)> {
    let previous = if let Some(parent) = parent.clone() {
        let (existing, recipe) = state
            .db(move |db| {
                if let Some(existing) = jobs::retry_receipt(db, &parent)? {
                    return Ok((Some(existing), None));
                }
                let job = store::job(db, &parent)?;
                if job["kind"] != JOB_KIND || job["retryable"] != true {
                    return Err(jobs::conflict("只有失败的重建任务可重试"));
                }
                let raw: String =
                    db.query_row("SELECT recipe FROM jobs WHERE id=?1", [parent], |row| {
                        row.get(0)
                    })?;
                Ok((None, Some(serde_json::from_str::<Recipe>(&raw)?)))
            })
            .await?;
        if let Some(existing) = existing {
            return Ok((existing, None));
        }
        recipe
    } else {
        None
    };
    let provider =
        providers::snapshot(state, previous.as_ref().map(|r| r.provider_id.clone())).await?;
    jobs::check_embedding_model(&provider)?;
    let recipe = Recipe {
        provider_id: jobs::resolved_provider_id(&provider)?,
        fingerprint: providers::fingerprint(&provider),
    };
    if previous.is_some_and(|old| old.fingerprint != recipe.fingerprint) {
        return Err(jobs::conflict("向量模型已变更，请开始新的全量重建"));
    }
    let id = id();
    let ticket = jobs::Ticket::index(id.clone());
    let (receipt, inserted) = state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(parent) = &parent && let Some(existing) = jobs::retry_receipt(&tx, parent)? {
            return Ok((existing, false));
        }
        if tx.query_row("SELECT EXISTS(SELECT 1 FROM jobs WHERE kind=?1 AND status IN ('queued','running'))", [JOB_KIND], |row| row.get::<_, bool>(0))? {
            return Err(jobs::conflict("已有进行中的全量索引重建"));
        }
        tx.execute("INSERT INTO jobs(id,kind,status,phase,recipe,retry_of,created_at,updated_at)
            VALUES(?1,?2,'queued','queued',?3,?4,?5,?5)", params![id, JOB_KIND, serde_json::to_string(&recipe)?, parent, now()])?;
        let total = if let Some(parent) = &parent {
            let count = tx.execute("INSERT INTO index_work(job_id,kind,record_id,revision)
                SELECT ?1,kind,record_id,revision FROM index_work WHERE job_id=?2", params![id,parent])?;
            tx.execute("DELETE FROM index_work WHERE job_id=?1", [parent])?;
            count
        } else {
            // Capture committed identities and revisions, not private text or credentials.
            tx.execute(&format!("INSERT INTO index_work(job_id,kind,record_id,revision)
                SELECT ?1,'source',s.id,{SOURCE_REVISION} FROM sources s
                    WHERE s.status='ready' AND EXISTS(SELECT 1 FROM chunks c WHERE c.source_id=s.id)
                UNION ALL SELECT ?1,'note',id,index_revision FROM notes
                    WHERE trim(content,char(9,10,11,12,13,32,160,12288))!=''
                UNION ALL SELECT ?1,'insight',i.id,i.index_revision FROM source_insights i JOIN sources s ON s.id=i.source_id
                    WHERE s.status='ready' AND trim(i.content,char(9,10,11,12,13,32,160,12288))!=''"), [&id])?
        };
        let total = u32::try_from(total).map_err(|_| ApiError::validation("索引记录数超过支持上限"))?;
        // Inherit the dimension checkpoint for records already published by the parent.
        tx.execute("UPDATE jobs SET progress_total=?1,result=?2,scope=(SELECT scope FROM jobs WHERE id=?4)
            WHERE id=?3", params![total, json!({"sources":0,"notes":0,"insights":0,"skipped":0,"failed":0}).to_string(), id, parent])?;
        let receipt = store::job(&tx, &id)?;
        tx.commit()?;
        Ok((receipt, true))
    }).await?;
    Ok((receipt, inserted.then_some((ticket, provider))))
}

#[derive(Clone)]
struct Item {
    kind: Kind,
    id: String,
    revision: String,
}
impl Item {
    fn current(&self, db: &Connection) -> Result<bool> {
        record_index::matches(db, self.kind, &self.id, &self.revision)
    }
}

fn pending(db: &Connection, id: &str) -> Result<Option<Item>> {
    let row = db.query_row("SELECT kind,record_id,revision FROM index_work WHERE job_id=?1 AND outcome='pending' ORDER BY kind,record_id LIMIT 1",
        [id], |row| Ok((row.get::<_, String>(0)?, row.get(1)?, row.get(2)?))).optional()?;
    row.map(|(kind, id, revision)| {
        Ok(Item {
            kind: Kind::parse(&kind).ok_or_else(|| ApiError::internal("未知索引记录类型"))?,
            id,
            revision,
        })
    })
    .transpose()
}

async fn run(
    state: &AppState,
    ticket: &jobs::Ticket,
    provider: &providers::ProviderSnapshot,
) -> Result<()> {
    let _slot = state
        .job_slots
        .acquire()
        .await
        .map_err(|_| ApiError::internal("后台任务队列不可用"))?;
    if !jobs::claim(state, ticket).await? {
        return Ok(());
    }
    let fingerprint = providers::fingerprint(provider);
    let job_id = ticket.id.clone();
    let mut dimension = state
        .db(move |db| {
            Ok(db
                .query_row(
                    "SELECT CAST(scope AS INTEGER) FROM jobs WHERE id=?1",
                    [&job_id],
                    |row| row.get::<_, Option<u32>>(0),
                )?
                .map(|n| n as usize))
        })
        .await?;
    loop {
        let task = ticket.clone();
        let next = state
            .db(move |db| {
                if !task.check(db, "running")? {
                    return Ok(None);
                }
                pending(db, &task.id)?
                    .map(|item| {
                        let chunks = if item.current(db)? {
                            record_index::load(db, item.kind, &item.id)?
                        } else {
                            Vec::new()
                        };
                        Ok((item, chunks))
                    })
                    .transpose()
            })
            .await?;
        let Some((item, chunks)) = next else { break };
        let outcome = embed_item(state, ticket, &item, provider, &chunks, dimension).await?;
        let task = ticket.clone();
        let fp = fingerprint.clone();
        let committed = state.db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            if !task.check(&tx, "running")? { return Ok(None); }
            let outcome = if item.current(&tx)? { outcome } else { Outcome::Skipped };
            let (key, error, indexed_dimension) = match outcome {
                Outcome::Indexed(vectors) => {
                    let dimension = vectors.first().map(Vec::len);
                    record_index::publish(&tx, item.kind, &item.revision, &fp, &chunks, vectors)?;
                    let key = match item.kind { Kind::Source => "$.sources", Kind::Note => "$.notes", Kind::Insight => "$.insights" };
                    (key, None, dimension)
                }
                Outcome::Skipped => ("$.skipped", None, None),
                Outcome::Failed(error) => ("$.failed", Some(error.message), None),
            };
            if error.is_some() {
                tx.execute("UPDATE index_work SET outcome='failed' WHERE job_id=?1 AND kind=?2 AND record_id=?3", params![task.id,item.kind.name(),item.id])?;
            } else {
                tx.execute("DELETE FROM index_work WHERE job_id=?1 AND kind=?2 AND record_id=?3", params![task.id,item.kind.name(),item.id])?;
            }
            tx.execute("UPDATE jobs SET progress_done=progress_done+1,result=json_set(result,?1,json_extract(result,?1)+1),
                error=COALESCE(error,?2),scope=COALESCE(scope,?3),updated_at=?4 WHERE id=?5",
                params![key, error, indexed_dimension.map(|n| n.to_string()), now(), task.id])?;
            tx.commit()?;
            Ok(Some(indexed_dimension))
        }).await?;
        match committed {
            None => return Ok(()),
            Some(Some(new)) => dimension = Some(new),
            Some(None) => {}
        }
    }
    let id = ticket.id.clone();
    state.db(move |db| {
        db.execute("UPDATE jobs SET status=CASE WHEN json_extract(result,'$.failed')>0 THEN 'failed' ELSE 'completed' END,
            phase='done',updated_at=?1 WHERE id=?2 AND status='running'", params![now(), id])?;
        Ok(())
    }).await
}

enum Outcome {
    Indexed(Vec<Vec<f64>>),
    Failed(ApiError),
    Skipped,
}

async fn embed_item(
    state: &AppState,
    ticket: &jobs::Ticket,
    item: &Item,
    provider: &providers::ProviderSnapshot,
    chunks: &[crate::retrieval::Chunk],
    mut dimension: Option<usize>,
) -> Result<Outcome> {
    if chunks.is_empty() {
        return Ok(Outcome::Skipped);
    }
    let mut vectors = Vec::with_capacity(chunks.len());
    for batch in chunks.chunks(jobs::EMBED_BATCH) {
        let texts = batch
            .iter()
            .map(|chunk| chunk.content.clone())
            .collect::<Vec<_>>();
        let task = ticket.clone();
        let current = item.clone();
        if !state
            .db(move |db| {
                if !task.check(db, "running")? || !current.current(db)? {
                    return Ok(false);
                }
                db.execute(
                    "UPDATE jobs SET phase='provider',updated_at=?1 WHERE id=?2",
                    params![now(), task.id],
                )?;
                Ok(true)
            })
            .await?
        {
            return Ok(Outcome::Skipped);
        }
        let replies = match providers::embed(state, provider, &texts).await {
            Ok(replies) => replies,
            Err(error) => return Ok(Outcome::Failed(error)),
        };
        for reply in replies {
            if dimension.is_some_and(|size| size != reply.len()) {
                return Ok(Outcome::Failed(ApiError::provider(
                    "embedding 服务在同一任务中返回不同向量维度",
                )));
            }
            dimension = Some(reply.len());
            vectors.push(reply);
        }
    }
    Ok(Outcome::Indexed(vectors))
}
