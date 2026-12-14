//! The publication barrier is a database condition, not an in-memory flag.
//! Every writer must call publish from its own final artifact transaction.
use super::{STEP, stopped};
use crate::{ApiError, AppState, Result, job_steps, now};
use rusqlite::{Connection, params};
use serde_json::json;

#[derive(Clone)]
pub(crate) struct Ticket {
    pub(super) id: String,
    pub(super) notebook: String,
    pub(super) kind: &'static str,
    pub(super) step_id: String,
}

impl Ticket {
    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    pub(crate) fn check(&self, db: &Connection) -> Result<()> {
        let active: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM jobs j JOIN workflow_steps s ON s.job_id=j.id
             WHERE j.id=?1 AND j.notebook_id=?2 AND j.kind=?3 AND j.status='running'
               AND s.id=?4 AND s.state='running')",
            params![self.id, self.notebook, self.kind, self.step_id],
            |row| row.get(0),
        )?;
        if !active {
            return Err(stopped());
        }
        Ok(())
    }

    pub(crate) fn publish(
        &self,
        tx: &Connection,
        entity_id: &str,
        revision_id: Option<&str>,
    ) -> Result<()> {
        if tx.is_autocommit() || entity_id.is_empty() {
            return Err(ApiError::internal("生成结果缺少发布事务或成果标识"));
        }
        self.check(tx)?;
        let result = json!({"result_ref":{
            "kind":self.kind, "id":entity_id, "revision_id":revision_id,
        }});
        if !job_steps::complete_step(tx, &self.step_id, &self.id, STEP, &result)? {
            return Err(stopped());
        }
        if tx.execute(
            "UPDATE jobs SET status='completed',phase='done',progress_done=1,result=?1,updated_at=?2
             WHERE id=?3 AND status='running' AND notebook_id=?4",
            params![result.to_string(), now(), self.id, self.notebook],
        )? != 1 { return Err(stopped()); }
        job_steps::emit_event(tx, &self.id, None, "job_completed", &result)?;
        Ok(())
    }

    // Guard against a new adapter returning success without recording a
    // result. Never fabricate success from a handler's JSON response.
    pub(super) async fn confirm_commit(&self, state: &AppState) -> Result<()> {
        let id = self.id.clone();
        state.db_read(move |db| {
            let committed: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM jobs WHERE id=?1 AND status='completed' AND result IS NOT NULL)",
                [&id], |row| row.get(0),
            )?;
            if !committed { return Err(stopped()); }
            Ok(())
        }).await
    }
}
