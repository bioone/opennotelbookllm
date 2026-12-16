//! R3-T18: the durable job row that anchors a blind review's two dispatches.
//!
//! The review endpoint is synchronous, but its model calls must obey the same
//! budget and ledger rules as every other dispatch. This module owns the small
//! amount of bookkeeping that makes that true: a job row with one running
//! workflow step (so the shared reservation path accepts the calls), its
//! closing transition and the input digest that detects a sample withdrawn
//! between the control and the styled draft. Keeping this out of `style.rs`
//! keeps the rule derivation and the review transaction independently
//! readable.
use crate::{ApiError, Result, id, job_steps, jobs, retrieval, store};
use rusqlite::{Connection, TransactionBehavior, params};

/// The job kind that anchors a blind review's two dispatches in the shared
/// usage ledger. It is deliberately not a studio job: the endpoint stays
/// synchronous and the job row exists only so the ledger, the notebook request
/// cap and the step keys apply exactly as they do to every other model call.
pub(crate) const REVIEW_JOB: &str = "style_review";

/// Open the review job and its single running step in one transaction. The
/// step carries the digest of the exact inputs the pair is about to use, so an
/// interrupted review is explainable from its own row.
pub(super) fn open_review_job(
    db: &mut Connection,
    notebook_id: &str,
    artifact_id: &str,
    revision_id: &str,
    section_id: &str,
    genre: &str,
) -> Result<String> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    store::notebook(&tx, notebook_id)?;
    let job_id = id();
    let timestamp = crate::now();
    tx.execute(
        "INSERT INTO jobs(id,kind,status,phase,notebook_id,created_at,updated_at,progress_done,progress_total,resumable,remote_state)
         VALUES(?1,?2,'running','blind_review',?3,?4,?4,0,2,1,'none')",
        params![job_id, REVIEW_JOB, notebook_id, timestamp],
    )?;
    let digest = retrieval::hash(&format!(
        "{artifact_id}\n{revision_id}\n{section_id}\n{genre}"
    ));
    job_steps::begin_step(
        &tx,
        &job_id,
        "blind_review",
        job_steps::StepKind::RemoteIdempotent,
        &digest,
        None,
    )?;
    tx.commit()?;
    Ok(job_id)
}

/// Close the review job after both dispatches (or the first failure) settled.
/// The job row is bookkeeping for the ledger; it never changes the reply.
pub(super) fn close_review_job(db: &Connection, job_id: &str, error: Option<&str>) -> Result<()> {
    let timestamp = crate::now();
    match error {
        Some(message) => {
            db.execute(
                "UPDATE workflow_steps SET state='failed',error=?1,updated_at=?2 WHERE job_id=?3 AND state='running'",
                params![message, timestamp, job_id],
            )?;
            db.execute(
                "UPDATE jobs SET status='failed',phase='blind_review',error=?1,updated_at=?2 WHERE id=?3",
                params![message, timestamp, job_id],
            )?;
        }
        None => {
            db.execute(
                "UPDATE workflow_steps SET state='completed',updated_at=?1 WHERE job_id=?2 AND state='running'",
                params![timestamp, job_id],
            )?;
            db.execute(
                "UPDATE jobs SET status='completed',phase='blind_review',progress_done=2,updated_at=?1 WHERE id=?2",
                params![timestamp, job_id],
            )?;
        }
    }
    Ok(())
}

