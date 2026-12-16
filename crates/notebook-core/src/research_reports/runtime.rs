//! Research reuses jobs, workflow_steps and job_events. A new report and its
//! job share a locally generated ID. Old/imported reports have no matching job.
use super::{MAX_ROUNDS, RunInput, gaps::execute_report, load_report};
use crate::{ApiError, AppState, Result, job_steps, jobs, now, retrieval, store};
use axum::{Json, http::StatusCode};
use futures_util::FutureExt;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::panic::AssertUnwindSafe;
use tokio::sync::oneshot;

pub(super) const KIND: &str = "research_report";

pub(super) async fn submit(
    state: AppState,
    input: RunInput,
    background: bool,
    key: Option<String>,
) -> Result<(StatusCode, Json<Value>)> {
    let report_id = input.report_id.clone();
    let (ack, admitted) = oneshot::channel();
    // The runner owns admission, so losing the HTTP connection just after
    // commit cannot strand a "running" report with no worker.
    let run = tokio::spawn(run_report(state.clone(), input, key, ack));
    if background && let Ok(receipt) = admitted.await {
        return Ok((StatusCode::ACCEPTED, Json(receipt)));
    }
    run.await
        .map_err(|_| ApiError::internal("研究报告任务异常终止"))??;
    let stored = state.db_read(move |db| load_report(db, &report_id)).await?;
    Ok((StatusCode::OK, Json(stored)))
}

/// The fingerprint covers the selected records, replay content, question,
/// budget and public model configuration. Only its digest enters the job.
fn recipe(input: &RunInput) -> Result<String> {
    let provider = &input.provider;
    let material = serde_json::to_string(&(
        &input.notebook_id,
        &input.question,
        input.budget,
        &input.expected_stamp,
        &input.source,
        &provider["id"],
        &provider["kind"],
        &provider["base_url"],
        &provider["chat_model"],
        &provider["source_chat_context_tokens"],
    ))?;
    Ok(json!({"schema_version":1, "budget":input.budget, "request_digest":retrieval::hash(&material)}).to_string())
}

async fn admit(state: &AppState, input: &RunInput, key: Option<String>) -> Result<Option<Value>> {
    let id = input.report_id.clone();
    let notebook = input.notebook_id.clone();
    let question = input.question.clone();
    let budget = input.budget;
    let recipe = recipe(input)?;
    state.db(move |db| {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        store::notebook(&tx, &notebook)?;
        // The lookup and both inserts must share a write lock. A duplicate
        // receives the existing receipt even when its first run has finished.
        if let Some(key) = &key {
            let previous = tx.query_row(
                "SELECT id, COALESCE(kind=?2 AND notebook_id=?3 AND recipe=?4,0)
                 FROM jobs WHERE idempotency_key=?1",
                params![key, KIND, notebook, recipe],
                |row| Ok((row.get::<_, String>(0)?,row.get::<_, bool>(1)?)),
            ).optional()?;
            if let Some((old, same)) = previous {
                if !same {
                    return Err(jobs::conflict("这次提交对应的研究条件已变化，请重新发起研究"));
                }
                let job = store::job(&tx,&old)?;
                return Ok(Some(json!({"job_id":old,"report_id":old,"status":job["status"],
                    "result_ref":job["result"]["result_ref"]})));
            }
        }
        let ts = now();
        tx.execute(
            "INSERT INTO research_reports(id, notebook_id, question, budget, searches_used, rounds,
             stop_reason, report_json, status, created_at, updated_at)
             VALUES(?1,?2,?3,?4,0,0,'','{}','running',?5,?5)",
            params![id, notebook, question, budget, ts],
        )?;
        // No question, evidence, provider, URL or model response enters the
        // shared job centre. The report owns those fields.
        let total = 1 + 2 * (budget as usize).min(MAX_ROUNDS);
        tx.execute(
            "INSERT INTO jobs(id,kind,notebook_id,status,phase,recipe,scope,progress_total,created_at,updated_at,idempotency_key)
             VALUES(?1,?2,?3,'queued','queued',?4,?1,?5,?6,?6,?7)",
            params![id, KIND, notebook, recipe, total as i64, ts, key],
        )?;
        job_steps::emit_event(&tx, &id, None, "job_queued", &json!({"budget":budget}))?;
        tx.commit()?;
        Ok(None)
    }).await
}

async fn run_report(
    state: AppState,
    input: RunInput,
    key: Option<String>,
    ack: oneshot::Sender<Value>,
) -> Result<()> {
    let report_id = input.report_id.clone();
    let mut changes = state.job_cancellations.subscribe();
    if let Some(existing) = admit(&state, &input, key).await? {
        let _ = ack.send(existing);
        return Ok(());
    }
    let _ = ack.send(json!({"job_id":report_id, "report_id":report_id, "status":"queued"}));
    // The concurrency setting caps simultaneous remote work. The admission
    // answer is sent first so a full queue never blocks the request; the claim
    // only promotes the task once its slot is held and it is still queued.
    let _slot = state
        .job_slots
        .acquire()
        .await
        .map_err(|_| ApiError::internal("后台任务队列不可用"))?;
    let claimed = {
        let id = report_id.clone();
        state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let changed = tx.execute(
                    "UPDATE jobs SET status='running',phase='prepare',updated_at=?1
                     WHERE id=?2 AND kind=?3 AND status='queued'",
                    params![now(), id, KIND],
                )?;
                if changed != 0 {
                    job_steps::emit_event(&tx, &id, None, "job_started", &json!({}))?;
                }
                tx.commit()?;
                Ok(changed != 0)
            })
            .await?
    };
    if !claimed {
        return Ok(());
    }
    let execution = crate::usage_ledger::track(&report_id, execute_report(&state, input));
    let outcome = {
        let run = AssertUnwindSafe(execution).catch_unwind();
        tokio::pin!(run);
        loop {
            tokio::select! {
                result = &mut run => break result.unwrap_or_else(|_| Err(ApiError::internal("研究报告任务异常终止"))),
                Ok(()) = changes.changed() => {
                    let id = report_id.clone();
                    match state.db_read(move |db| store::job(db, &id)).await {
                        Ok(job) if job["status"] == "cancelled" => return Err(jobs::conflict("研究任务已取消")),
                        Err(error) => break Err(error),
                        _ => {}
                    }
                }
            }
        }
    };
    if let Err(error) = &outcome {
        let message = failure_message(error);
        let id = report_id.clone();
        state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if store::job(&tx, &id)?["status"] == "running" {
                    interrupt_steps(&tx, &id, "failed")?;
                    tx.execute(
                        "UPDATE research_reports SET status='failed', error=?1, updated_at=?2
                    WHERE id=?3 AND status='running'",
                        params![message, now(), id],
                    )?;
                    tx.execute(
                        "UPDATE jobs SET status='failed', error=?1, updated_at=?2
                    WHERE id=?3 AND status='running'",
                        params![message, now(), id],
                    )?;
                    job_steps::emit_event(&tx, &id, None, "job_failed", &json!({}))?;
                }
                tx.commit()?;
                Ok(())
            })
            .await?;
    }
    outcome
}

// Provider errors may echo user material. Only persist fixed descriptions.
fn failure_message(error: &ApiError) -> &'static str {
    match error.code {
        "usage_budget_exhausted" => "本笔记本的请求额度已用尽，未生成研究报告",
        "conflict" => "研究依据或任务状态发生变化，未保存本次报告",
        "egress_blocked" => "当前资料外发策略不允许本次研究请求",
        "provider_timeout" => "远程请求超时，结果未知，未自动重试",
        "provider" => "模型或检索服务未返回可用结果，请核对服务与报告引用",
        "validation" => "研究输入或上下文预算不符合要求",
        _ => "研究任务未完成，未发布报告",
    }
}

fn interrupt_steps(db: &Connection, id: &str, local_state: &str) -> Result<()> {
    db.execute(
        "UPDATE workflow_steps SET state=CASE WHEN kind='remote_unknown' THEN 'unknown_remote' ELSE ?1 END,
         updated_at=?2 WHERE job_id=?3 AND state IN ('running','pending')",
        params![local_state, now(), id],
    )?;
    db.execute(
        "UPDATE jobs SET remote_state='unknown' WHERE id=?1 AND EXISTS(
          SELECT 1 FROM workflow_steps WHERE job_id=?1 AND state='unknown_remote')",
        [id],
    )?;
    Ok(())
}

/// Called inside the shared cancel transaction. Only the first writer can
/// change a running report. A cancellation after publication is a no-op.
pub(crate) fn cancel_job(db: &Connection, id: &str) -> Result<()> {
    let changed = db.execute(
        "UPDATE research_reports SET status='interrupted', stop_reason='cancelled',
         error='研究已取消，未发布报告', updated_at=?1 WHERE id=?2 AND status='running'
         AND EXISTS(SELECT 1 FROM jobs WHERE id=?2 AND kind=?3)",
        params![now(), id, KIND],
    )?;
    if changed == 1 {
        interrupt_steps(db, id, "cancelled")?;
    }
    Ok(())
}

pub(crate) fn cancel_for_notebook(db: &Connection, notebook: &str) -> Result<()> {
    let mut query =
        db.prepare("SELECT id FROM jobs WHERE kind=?1 AND notebook_id=?2 AND status='running'")?;
    let ids = query
        .query_map(params![KIND, notebook], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for id in ids {
        cancel_job(db, &id)?;
        job_steps::emit_event(db, &id, None, "job_cancelled", &json!({}))?;
    }
    Ok(())
}

/// job_steps has already identified remote_unknown steps. Neither those nor
/// safely interrupted local steps can replay a stale library snapshot.
pub(crate) fn reconcile_on_startup(db: &Connection) -> Result<()> {
    let mut query = db.prepare(
        "SELECT id,remote_state FROM jobs WHERE kind=?1 AND status IN ('queued','running')",
    )?;
    let pending = query
        .query_map([KIND], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for (id, remote) in pending {
        let message = if remote == "unknown" {
            "研究中断，远程请求结果未知，未自动重试。请先核对服务记录。"
        } else {
            "研究中断，未自动重试。可重新生成报告。"
        };
        db.execute(
            "UPDATE jobs SET status='failed', resumable=0, error=?1, updated_at=?2 WHERE id=?3",
            params![message, now(), id],
        )?;
        db.execute(
            "UPDATE research_reports SET status='interrupted', error=?1, updated_at=?2
             WHERE id=?3 AND status='running'",
            params![message, now(), id],
        )?;
        job_steps::emit_event(
            db,
            &id,
            None,
            "job_interrupted",
            &json!({"remote_state":remote}),
        )?;
    }
    // Legacy and restored reports do not have a local job.
    db.execute(
        "UPDATE research_reports SET status='interrupted',
         error=COALESCE(error, '应用上次退出时研究未完成，未自动重试；请重新生成。'),
         updated_at=?1 WHERE status='running'",
        [now()],
    )?;
    Ok(())
}
