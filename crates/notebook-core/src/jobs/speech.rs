//! Keep the existing podcast retry lineage and episode guard, adding the same
//! durable step and result reference as other Studio operations.
use crate::{ApiError, Result, job_steps, jobs, retrieval, studio_jobs};
use rusqlite::Connection;
use serde_json::{Value, json};

const STEP: &str = "speech";

pub(super) fn begin(tx: &Connection, id: &str, episode: &str) -> Result<()> {
    job_steps::emit_event(tx, id, None, "job_started", &json!({}))?;
    job_steps::begin_step(
        tx,
        id,
        STEP,
        job_steps::StepKind::RemoteUnknown,
        &retrieval::hash(&format!("{episode}:{id}")),
        None,
    )?
    .ok_or_else(|| jobs::conflict("播客任务已停止"))?;
    Ok(())
}

pub(super) fn complete(
    tx: &Connection,
    id: &str,
    episode: &str,
    result: Option<&mut Value>,
) -> Result<()> {
    let item = result.ok_or_else(|| ApiError::internal("播客任务缺少成果标识"))?;
    let step: String = tx.query_row(
        "SELECT id FROM workflow_steps WHERE job_id=?1 AND step_key=?2 AND state='running'",
        [id, STEP],
        |row| row.get(0),
    )?;
    let reference = json!({"kind":"podcast_speech","id":episode,"revision_id":item["timeline_id"]});
    item["result_ref"] = reference.clone();
    let output = json!({"result_ref":reference});
    if !job_steps::complete_step(tx, &step, id, STEP, &output)? {
        return Err(jobs::conflict("播客任务已停止"));
    }
    job_steps::emit_event(tx, id, None, "job_completed", &output)?;
    Ok(())
}

pub(crate) fn fail_podcast(db: &mut Connection, id: &str, error: &str) -> Result<()> {
    // Never copy a vendor message or a transcript into the shared job centre.
    let label = if error.contains("仅本机") {
        "当前为仅本机模式，未发送远程合成请求"
    } else if error.contains("确认已通过审阅") {
        "请先确认已通过审阅的播客台词"
    } else if error.contains("额度") {
        "本笔记本的请求额度已用尽，未继续合成"
    } else if error.contains("生成期间") || error.contains("关联关系") {
        "来源资料已撤销或变化，配音已停止，请重新审阅台词"
    } else {
        "播客任务未完成，请检查台词、语音设置和模型服务"
    };
    studio_jobs::fail(db, id, label)
}
