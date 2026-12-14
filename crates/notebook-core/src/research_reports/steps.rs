//! Persist a bounded attempt around each external call. A step receipt never
//! contains the prompt or the reply, and cannot be reused by another report.
use crate::{
    AppState, Result,
    job_steps::{self, StepKind},
    jobs, now, retrieval,
};
use rusqlite::{TransactionBehavior, params};
use serde_json::json;
use std::future::Future;

pub(super) enum Step {
    Synthesis(usize),
    Search { round: usize, replay: bool },
}

impl Step {
    fn metadata(&self) -> (&'static str, String, StepKind) {
        match self {
            Self::Synthesis(n) => (
                "synthesis",
                format!("synthesis:{n}"),
                StepKind::RemoteUnknown,
            ),
            Self::Search { round, replay } => (
                "retrieval",
                format!("search:{round}"),
                if *replay {
                    StepKind::LocalDeterministic
                } else {
                    StepKind::RemoteIdempotent
                },
            ),
        }
    }
}

pub(super) async fn run<T>(
    state: &AppState,
    report: &str,
    step: Step,
    work: impl Future<Output = Result<T>>,
) -> Result<T> {
    let (phase, key, kind) = step.metadata();
    let id = report.to_owned();
    let step_id = state
        .db({
            let key = key.clone();
            let id = id.clone();
            move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let digest = retrieval::hash(&format!("{id}:{key}"));
                let step_id = job_steps::begin_step(&tx, &id, &key, kind, &digest, None)?
                    .ok_or_else(|| jobs::conflict("研究任务已取消或结束"))?;
                tx.execute(
                    "UPDATE jobs SET phase=?1,updated_at=?2 WHERE id=?3",
                    params![phase, now(), id],
                )?;
                tx.commit()?;
                Ok(step_id)
            }
        })
        .await?;
    // Never hold a SQLite transaction across a model call or a web request.
    let result = work.await;
    let code = result.as_ref().err().map(|error| error.code);
    state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let active: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM jobs WHERE id=?1 AND status='running')",
                [&id],
                |row| row.get(0),
            )?;
            if !active {
                return Err(jobs::conflict("研究任务已取消或结束"));
            }
            if let Some(code) = code {
                let uncertain = kind == StepKind::RemoteUnknown
                    && matches!(code, "provider" | "provider_timeout");
                let message = match code {
                    "usage_budget_exhausted" => "请求额度已用尽，未发送请求",
                    "egress_blocked" => "外发策略拒绝了此次请求",
                    _ if uncertain => "远程请求结果未知，未自动重试",
                    _ => "研究步骤未完成",
                };
                job_steps::fail_step(&tx, &step_id, &id, &key, message)?;
                if uncertain {
                    tx.execute(
                        "UPDATE workflow_steps SET state='unknown_remote' WHERE id=?1",
                        [&step_id],
                    )?;
                    tx.execute("UPDATE jobs SET remote_state='unknown' WHERE id=?1", [&id])?;
                }
            } else {
                job_steps::complete_step(&tx, &step_id, &id, &key, &json!({}))?;
                tx.execute(
                    "UPDATE jobs SET progress_done=progress_done+1,updated_at=?1 WHERE id=?2",
                    params![now(), id],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
        .await?;
    result
}
