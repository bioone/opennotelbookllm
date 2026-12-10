//! Studio task receipts for the in-app inbox and optional desktop delivery.
use crate::{ApiError, AppState, Result, artifacts, now, studio_evidence};
use axum::{
    Json, Router,
    extract::{Path, State},
    routing::{get, post},
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde::Serialize;
use serde_json::{Value, json};

const PAGE_LIMIT: i64 = 100;
const DESKTOP_BATCH: i64 = 10;
// These are the Studio generation actions with durable jobs. Podcast jobs
// surface an honest task status without trying to turn the episode into an artifact.
const ELIGIBLE: &str = "jobs.kind IN ('artifact_generate','podcast_speech')
    AND jobs.status IN ('completed','failed','cancelled')";

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS job_notification_state(
            job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
            read_at TEXT,
            desktop_claimed_at TEXT
         );",
    )?;
    // Use the set of terminal receipts present during the migration rather
    // than a clock cutoff. Previously pending work may still produce a notification.
    db.execute(
        &format!(
            "INSERT OR IGNORE INTO job_notification_state(job_id,read_at)
             SELECT jobs.id,?1 FROM jobs WHERE {ELIGIBLE}"
        ),
        [now()],
    )?;
    db.execute("UPDATE schema_meta SET version=39", [])?;
    Ok(())
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/jobs/notifications", get(list))
        .route("/api/jobs/{id}/notification/read", post(read))
        .route("/api/jobs/notifications/desktop-claim", post(claim))
}

#[derive(Debug, Serialize, PartialEq, Eq)]
struct ArtifactLink {
    artifact_id: String,
    revision_id: String,
}

#[derive(Debug, Serialize)]
struct JobNotification {
    job_id: String,
    kind: String,
    status: String,
    notebook_id: Option<String>,
    updated_at: String,
    read_at: Option<String>,
    error: Option<String>,
    result: Option<ArtifactLink>,
}

#[derive(Serialize)]
struct Inbox {
    notifications: Vec<JobNotification>,
    unread_count: i64,
}

#[derive(Serialize)]
struct DesktopClaims {
    notifications: Vec<JobNotification>,
}

fn result_link(
    db: &Connection,
    notice: &JobNotification,
    raw: Option<&str>,
) -> Result<Option<ArtifactLink>> {
    if notice.kind != artifacts::ARTIFACT_JOB || notice.status != "completed" {
        return Ok(None);
    }
    let Some(notebook) = &notice.notebook_id else {
        return Ok(None);
    };
    let Some(result) = raw
        .filter(|value| value.len() <= 4096)
        .and_then(|value| serde_json::from_str::<Value>(value).ok())
    else {
        return Ok(None);
    };
    let (Some(artifact_id), Some(revision_id)) = (
        result["artifact_id"].as_str(),
        result["revision_id"].as_str(),
    ) else {
        return Ok(None);
    };
    if !studio_evidence::canonical_id(artifact_id) || !studio_evidence::canonical_id(revision_id) {
        return Ok(None);
    }
    let live: bool = db
        .prepare_cached(
            "SELECT EXISTS(
            SELECT 1 FROM artifacts a
            JOIN notebooks n ON n.id=a.notebook_id
            JOIN artifact_revisions r ON r.artifact_id=a.id
            WHERE a.id=?1 AND r.id=?2 AND n.id=?3 AND r.job_id=?4 AND r.origin='generated'
        )",
        )?
        .query_row(
            params![artifact_id, revision_id, notebook, notice.job_id],
            |row| row.get(0),
        )?;
    Ok(live.then(|| ArtifactLink {
        artifact_id: artifact_id.into(),
        revision_id: revision_id.into(),
    }))
}

fn read_page(db: &Connection, desktop: bool) -> Result<Vec<JobNotification>> {
    let candidates = if desktop {
        "AND state.read_at IS NULL AND state.desktop_claimed_at IS NULL"
    } else {
        ""
    };
    let limit = if desktop { DESKTOP_BATCH } else { PAGE_LIMIT };
    let mut statement = db.prepare(&format!(
        "SELECT jobs.id,jobs.kind,jobs.status,jobs.notebook_id,jobs.updated_at,
                state.read_at,jobs.error,jobs.result
         FROM jobs LEFT JOIN job_notification_state state ON state.job_id=jobs.id
         WHERE {ELIGIBLE} {candidates}
         ORDER BY state.read_at IS NULL DESC,jobs.updated_at DESC,jobs.rowid DESC
         LIMIT ?1"
    ))?;
    let mut rows = statement.query([limit])?;
    let mut page = Vec::new();
    while let Some(row) = rows.next()? {
        let mut notice = JobNotification {
            job_id: row.get(0)?,
            kind: row.get(1)?,
            status: row.get(2)?,
            notebook_id: row.get(3)?,
            updated_at: row.get(4)?,
            read_at: row.get(5)?,
            error: row.get(6)?,
            result: None,
        };
        notice.result = result_link(db, &notice, row.get::<_, Option<String>>(7)?.as_deref())?;
        page.push(notice);
    }
    Ok(page)
}

fn inbox(db: &Connection) -> Result<Inbox> {
    let tx = db.unchecked_transaction()?;
    let unread_count = tx.query_row(
        &format!(
            "SELECT COUNT(*) FROM jobs
             LEFT JOIN job_notification_state state ON state.job_id=jobs.id
             WHERE {ELIGIBLE} AND state.read_at IS NULL"
        ),
        [],
        |row| row.get(0),
    )?;
    let records = Inbox {
        notifications: read_page(&tx, false)?,
        unread_count,
    };
    tx.commit()?;
    Ok(records)
}

fn mark_read(db: &Connection, job_id: &str) -> Result<()> {
    let changed = db.execute(
        &format!(
            "INSERT INTO job_notification_state(job_id,read_at)
             SELECT jobs.id,?2 FROM jobs WHERE jobs.id=?1 AND {ELIGIBLE}
             ON CONFLICT(job_id) DO UPDATE SET
                read_at=COALESCE(job_notification_state.read_at,excluded.read_at)"
        ),
        params![job_id, now()],
    )?;
    if changed != 1 {
        return Err(ApiError::missing("任务通知"));
    }
    Ok(())
}

fn desktop_claims(db: &mut Connection) -> Result<DesktopClaims> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let notifications = read_page(&tx, true)?;
    let timestamp = now();
    for notice in &notifications {
        tx.execute(
            "INSERT INTO job_notification_state(job_id,desktop_claimed_at) VALUES(?1,?2)
             ON CONFLICT(job_id) DO UPDATE SET desktop_claimed_at=excluded.desktop_claimed_at",
            params![notice.job_id, timestamp],
        )?;
    }
    tx.commit()?;
    Ok(DesktopClaims { notifications })
}

async fn list(State(state): State<AppState>) -> Result<Json<Inbox>> {
    Ok(Json(state.db_read(inbox).await?))
}

async fn read(State(state): State<AppState>, Path(job_id): Path<String>) -> Result<Json<Value>> {
    state.db(move |db| mark_read(db, &job_id)).await?;
    Ok(Json(json!({"ok": true})))
}

async fn claim(State(state): State<AppState>) -> Result<Json<DesktopClaims>> {
    Ok(Json(state.db(desktop_claims).await?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{id, store};
    use std::collections::HashSet;

    fn job(db: &Connection, kind: &str, status: &str, book: Option<&str>) -> String {
        let receipt = id();
        db.execute(
            "INSERT INTO jobs(id,kind,status,notebook_id,created_at,updated_at)
             VALUES(?1,?2,?3,?4,'2026-12-09T01:00:00Z','2026-12-09T01:00:00Z')",
            params![receipt, kind, status, book],
        )
        .unwrap();
        receipt
    }

    #[test]
    fn migration_marks_existing_studio_receipts_read_without_a_clock_cutoff() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        db.execute_batch(
            "DROP TABLE job_notification_state;
             UPDATE schema_meta SET version=38;",
        )
        .unwrap();
        let legacy = job(&db, "artifact_generate", "completed", None);
        job(&db, "source_import", "completed", None);
        store::initialize(&db).unwrap();
        let version: i64 = db
            .query_row("SELECT version FROM schema_meta", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 47);
        let baseline = inbox(&db).unwrap();
        assert_eq!(baseline.unread_count, 0);
        assert_eq!(baseline.notifications.len(), 1);
        assert_eq!(baseline.notifications[0].job_id, legacy);
        assert!(baseline.notifications[0].read_at.is_some());

        let fresh = job(&db, "podcast_speech", "failed", None);
        store::initialize(&db).unwrap();
        let after = inbox(&db).unwrap();
        assert_eq!(after.unread_count, 1);
        assert_eq!(after.notifications[0].job_id, fresh);
        assert!(after.notifications[0].read_at.is_none());
    }

    #[test]
    fn notifications_offer_only_the_result_revision_published_by_the_job_in_its_live_notebook() {
        let db = Connection::open_in_memory().unwrap();
        store::initialize(&db).unwrap();
        let book = store::create_notebook(&db, "工作区甲", "").unwrap();
        let book_id = book["id"].as_str().unwrap();
        let other = store::create_notebook(&db, "工作区乙", "").unwrap();
        let other_id = other["id"].as_str().unwrap();
        let owned = job(&db, "artifact_generate", "completed", Some(book_id));
        let wrong_job = job(&db, "artifact_generate", "completed", Some(book_id));
        let wrong_book = job(&db, "artifact_generate", "completed", Some(other_id));
        let podcast = job(&db, "podcast_speech", "completed", Some(book_id));
        let excluded = job(&db, "artifact_generate", "queued", Some(book_id));
        let artifact = id();
        let revision = id();
        db.execute(
            "INSERT INTO artifacts(id,notebook_id,kind,title,current_revision_id,created_at,updated_at)
             VALUES(?1,?2,'report','报告',?3,'now','now')",
            params![artifact, book_id, revision],
        ).unwrap();
        db.execute(
            "INSERT INTO artifact_revisions(id,artifact_id,revision_number,origin,job_id,scope_snapshot,title,sections_json,created_at)
             VALUES(?1,?2,1,'generated',?3,'{}','报告','[]','now')",
            params![revision, artifact, owned],
        ).unwrap();
        let result = json!({"artifact_id": artifact, "revision_id": revision}).to_string();
        for receipt in [&owned, &wrong_job, &wrong_book, &podcast] {
            db.execute(
                "UPDATE jobs SET result=?1 WHERE id=?2",
                params![result, receipt],
            )
            .unwrap();
        }

        let found = inbox(&db).unwrap();
        assert_eq!(found.unread_count, 4);
        for entry in found.notifications {
            if entry.job_id == owned {
                assert_eq!(
                    entry.result,
                    Some(ArtifactLink {
                        artifact_id: artifact.clone(),
                        revision_id: revision.clone(),
                    })
                );
            } else {
                assert!(entry.result.is_none(), "{entry:?}");
            }
        }
        assert!(mark_read(&db, &excluded).is_err());
        mark_read(&db, &owned).unwrap();
        assert_eq!(inbox(&db).unwrap().unread_count, 3);
        db.execute("DELETE FROM artifacts WHERE id=?1", [&artifact])
            .unwrap();
        let entry = inbox(&db)
            .unwrap()
            .notifications
            .into_iter()
            .find(|entry| entry.job_id == owned)
            .unwrap();
        assert!(entry.result.is_none());
        assert!(entry.read_at.is_some());
    }

    #[test]
    fn a_bounded_inbox_counts_all_unread_and_desktop_claims_survive_restart() {
        let area = tempfile::tempdir().unwrap();
        let path = area.path().join("notebook.sqlite3");
        let mut db = Connection::open(&path).unwrap();
        store::initialize(&db).unwrap();
        for _ in 0..PAGE_LIMIT + 2 {
            job(&db, "artifact_generate", "cancelled", None);
        }
        let read_job = job(&db, "artifact_generate", "completed", None);
        let listed = inbox(&db).unwrap();
        assert_eq!(listed.notifications.len(), PAGE_LIMIT as usize);
        assert_eq!(listed.unread_count, PAGE_LIMIT as i64 + 3);

        mark_read(&db, &read_job).unwrap();
        let read_at = |db: &Connection| -> String {
            db.query_row(
                "SELECT read_at FROM job_notification_state WHERE job_id=?1",
                [&read_job],
                |row| row.get(0),
            )
            .unwrap()
        };
        let first_read = read_at(&db);
        mark_read(&db, &read_job).unwrap();
        assert_eq!(read_at(&db), first_read);
        let first: HashSet<_> = desktop_claims(&mut db)
            .unwrap()
            .notifications
            .into_iter()
            .map(|entry| entry.job_id)
            .collect();
        assert_eq!(first.len(), DESKTOP_BATCH as usize);
        assert!(!first.contains(&read_job));
        assert_eq!(inbox(&db).unwrap().unread_count, PAGE_LIMIT as i64 + 2);
        drop(db);

        let mut reopened = Connection::open(path).unwrap();
        store::initialize(&reopened).unwrap();
        let second: HashSet<_> = desktop_claims(&mut reopened)
            .unwrap()
            .notifications
            .into_iter()
            .map(|entry| entry.job_id)
            .collect();
        assert_eq!(second.len(), DESKTOP_BATCH as usize);
        assert!(second.is_disjoint(&first));
        assert!(!second.contains(&read_job));
        assert_eq!(read_at(&reopened), first_read);
        assert_eq!(
            inbox(&reopened).unwrap().unread_count,
            PAGE_LIMIT as i64 + 2
        );
    }
}
