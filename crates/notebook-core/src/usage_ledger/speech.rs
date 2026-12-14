//! A multi-line narration cannot publish only its first line. Reserve the
//! full batch, then convert one hold into one dispatch in the same transaction.
use super::{ACTIVE_JOB, studio::Owner};
use crate::{ApiError, AppState, Result};
use axum::http::StatusCode;
use rusqlite::{Connection, TransactionBehavior, params};

pub(super) fn install(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS research_usage_holds(
            job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            remaining INTEGER NOT NULL CHECK(remaining >= 0)
         );
         CREATE INDEX IF NOT EXISTS idx_usage_hold_book ON research_usage_holds(notebook_id);
         CREATE TRIGGER IF NOT EXISTS drop_speech_hold AFTER UPDATE OF status ON jobs
         WHEN NEW.status NOT IN ('queued','running')
         BEGIN
             DELETE FROM research_usage_holds WHERE job_id=NEW.id;
         END;",
    )?;
    Ok(())
}

pub(super) fn exhausted(message: &str) -> ApiError {
    ApiError {
        status: StatusCode::CONFLICT,
        code: "usage_budget_exhausted",
        message: message.to_owned(),
    }
}

pub(super) fn fits(db: &Connection, book: &str, needed: i64) -> Result<bool> {
    Ok(db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM research_usage_limits
         WHERE notebook_id=?1 AND request_limit <
           ?2 + (SELECT COUNT(*) FROM research_usage WHERE notebook_id=?1)
              + (SELECT COALESCE(SUM(remaining),0) FROM research_usage_holds WHERE notebook_id=?1))",
        params![book, needed], |r| r.get(0),
    )?)
}

pub(crate) async fn preflight_speech(state: &AppState, lines: usize) -> Result<()> {
    let Ok(job) = ACTIVE_JOB.try_with(Clone::clone) else {
        return Ok(());
    };
    if lines == 0 {
        return Ok(());
    }
    let needed = i64::try_from(lines).map_err(|_| ApiError::validation("配音段数无效"))?;
    state
        .db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let owner = Owner::load(&tx, &job)?;
            owner.ensure_running()?;
            if !fits(&tx, &owner.book, needed)? {
                return Err(exhausted(
                    "本笔记本的剩余请求额度不够完成全部配音，未发送语音请求",
                ));
            }
            tx.execute(
                "INSERT INTO research_usage_holds(job_id, notebook_id, remaining) VALUES(?1,?2,?3)",
                params![job, owner.book, needed],
            )?;
            tx.commit()?;
            Ok(())
        })
        .await
}

pub(super) fn consume(db: &Connection, job: &str) -> Result<()> {
    db.execute(
        "UPDATE research_usage_holds SET remaining=remaining-1 WHERE job_id=?1 AND remaining>0",
        [job],
    )?;
    db.execute(
        "DELETE FROM research_usage_holds WHERE job_id=?1 AND remaining=0",
        [job],
    )?;
    Ok(())
}
