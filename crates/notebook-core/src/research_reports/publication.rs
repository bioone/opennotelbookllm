//! The only transition from running to completed. External work is finished
//! before we take the write lock. Failure rolls back candidates and status.
use super::{runtime::KIND, snapshot::scope_stamp};
use crate::{ApiError, Result, job_steps, jobs, now, research_candidates};
use rusqlite::{Connection, TransactionBehavior, params};
use serde_json::{Value, json};

pub(super) fn publish(
    db: &mut Connection,
    report_id: &str,
    notebook_id: &str,
    records: &[Value],
    expected: &[Value],
    report: &Value,
    stop_reason: &str,
) -> Result<()> {
    let evidence = report["evidence"]
        .as_array()
        .ok_or_else(|| ApiError::internal("研究依据格式无效"))?;
    let rounds = report["rounds"]
        .as_array()
        .ok_or_else(|| ApiError::internal("补证轮次格式无效"))?
        .len();
    let payload = report.to_string();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let running: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM jobs WHERE id=?1 AND kind=?2 AND notebook_id=?3 AND status='running')",
        params![report_id, KIND, notebook_id],
        |row| row.get(0),
    )?;
    if !running {
        return Err(jobs::conflict("研究任务已取消或结束，未发布报告"));
    }
    if scope_stamp(&tx, notebook_id, records)? != expected {
        return Err(jobs::conflict(
            "研究依据在生成期间发生了变化，未保存本次报告",
        ));
    }
    research_candidates::store_report_candidates(&tx, report_id, evidence)?;
    let changed = tx.execute(
        "UPDATE research_reports SET searches_used=?1, rounds=?1, stop_reason=?2,
         report_json=?3, status='completed', error=NULL, updated_at=?4
         WHERE id=?5 AND notebook_id=?6 AND status='running'",
        params![
            rounds as i64,
            stop_reason,
            payload,
            now(),
            report_id,
            notebook_id
        ],
    )?;
    if changed != 1 {
        return Err(jobs::conflict("报告已结束或已移除，未重复发布"));
    }
    let result = json!({
        "report_id": report_id,
        "result_ref": {"kind": KIND, "id": report_id},
        "stop_reason": stop_reason,
        "searches_used": rounds,
    });
    if tx.execute(
        "UPDATE jobs SET status='completed',phase='done',result=?1,progress_total=progress_done,
         updated_at=?2 WHERE id=?3 AND status='running'",
        params![result.to_string(), now(), report_id],
    )? != 1
    {
        return Err(jobs::conflict("研究任务已结束，未重复发布"));
    }
    job_steps::emit_event(&tx, report_id, None, "job_completed", &result)?;
    tx.commit()?;
    Ok(())
}
