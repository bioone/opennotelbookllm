//! Shared terminal transitions for generation and the existing speech jobs.
//! The dispatch ledger distinguishes an interrupted HTTP request from local
//! validation, queued work, or a completed call followed by local processing.
use super::is_studio_kind;
use crate::{Result, job_steps, now, podcast::SPEECH_JOB};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::json;

pub(super) fn error_label(code: &str) -> &'static str {
    match code {
        "usage_budget_exhausted" => "本笔记本的请求额度已用尽，未继续生成",
        "egress_blocked" => "当前为仅本机模式，未向远程服务发送资料",
        "conflict" => "资料或成果已发生变化，请重新核对",
        "validation" | "not_found" => "生成参数或关联资料无效，请重新核对",
        "provider" | "provider_timeout" => "模型服务没有返回可用结果，请检查服务和输入",
        _ => "生成任务未完成，未发布新的成果",
    }
}

fn managed(kind: &str) -> bool {
    is_studio_kind(kind) || kind == SPEECH_JOB
}

fn pending(db: &Connection, notebook: Option<&str>) -> Result<Vec<String>> {
    let mut query = db.prepare(
        "SELECT id, kind FROM jobs WHERE status IN ('queued','running')
         AND (?1 IS NULL OR notebook_id=?1)",
    )?;
    let rows = query.query_map([notebook], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut ids = Vec::new();
    for row in rows {
        let (id, kind) = row?;
        if managed(&kind) {
            ids.push(id);
        }
    }
    Ok(ids)
}

fn close_steps(db: &Connection, id: &str, terminal: &str) -> Result<bool> {
    let unknown: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM research_usage WHERE job_id=?1 AND status='unknown_remote')
           OR EXISTS(SELECT 1 FROM jobs WHERE id=?1 AND kind=?2 AND phase='provider'
               AND NOT EXISTS(SELECT 1 FROM workflow_steps WHERE job_id=?1))",
        params![id, SPEECH_JOB],
        |row| row.get(0),
    )?;
    let step_status = if unknown { "unknown_remote" } else { terminal };
    let message = unknown.then_some("远程请求结果未知，未自动重试");
    db.execute(
        "UPDATE workflow_steps SET state=?1,error=?2,updated_at=?3
         WHERE job_id=?4 AND state IN ('running','pending','unknown_remote')",
        params![step_status, message, now(), id],
    )?;
    db.execute(
        "UPDATE jobs SET remote_state=?1,resumable=0 WHERE id=?2",
        params![if unknown { "unknown" } else { "none" }, id],
    )?;
    Ok(unknown)
}

/// The caller also owns any domain-specific cancel intent in this transaction.
pub(crate) fn cancel(tx: &Connection, id: &str) -> Result<bool> {
    let kind = tx
        .query_row(
            "SELECT kind FROM jobs WHERE id=?1 AND status IN ('queued','running')",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if !kind.as_deref().is_some_and(managed) {
        return Ok(false);
    }
    if matches!(kind.as_deref(), Some("short_video" | "cinematic_video")) {
        crate::video::cancel_job(tx, id)?;
    }
    let unknown = close_steps(tx, id, "cancelled")?;
    tx.execute(
        "UPDATE jobs SET status='cancelled',updated_at=?1 WHERE id=?2 AND status IN ('queued','running')",
        params![now(),id],
    )?;
    job_steps::emit_event(
        tx,
        id,
        None,
        "job_cancelled",
        &json!({"unknown_remote":unknown}),
    )?;
    Ok(true)
}

pub(crate) fn cancel_for_notebook(tx: &Connection, notebook: &str) -> Result<()> {
    for id in pending(tx, Some(notebook))? {
        cancel(tx, &id)?;
    }
    Ok(())
}

pub(crate) fn fail(db: &mut Connection, id: &str, label: &'static str) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let active: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM jobs WHERE id=?1 AND status IN ('queued','running'))",
        [id],
        |row| row.get(0),
    )?;
    if !active {
        return Ok(());
    }
    let unknown = close_steps(&tx, id, "failed")?;
    let label = if unknown {
        "远程请求结果未知，未自动重试。请先核对服务记录。"
    } else {
        label
    };
    tx.execute(
        "UPDATE jobs SET status='failed',error=?1,updated_at=?2 WHERE id=?3",
        params![label, now(), id],
    )?;
    job_steps::emit_event(
        &tx,
        id,
        None,
        "job_failed",
        &json!({"unknown_remote":unknown}),
    )?;
    tx.commit()?;
    Ok(())
}

/// Called after the generic step repair. Never replay a generation command:
/// the original payload and any uploads were intentionally not persisted.
pub(crate) fn reconcile_on_startup(tx: &Connection) -> Result<()> {
    for id in pending(tx, None)? {
        let unknown = close_steps(tx, &id, "failed")?;
        let label = if unknown {
            "生成中断，远程请求结果未知，未自动重试。请先核对服务记录。"
        } else {
            "应用退出时尚未发布成果，未自动重试。请重新提交。"
        };
        tx.execute(
            "UPDATE jobs SET status='failed',error=?1,updated_at=?2 WHERE id=?3",
            params![label, now(), id],
        )?;
        job_steps::emit_event(
            tx,
            &id,
            None,
            "job_interrupted",
            &json!({"unknown_remote":unknown}),
        )?;
    }
    Ok(())
}
