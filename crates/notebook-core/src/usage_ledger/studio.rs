//! Extend the v51 ledger in place. Keep the table names and every old request.
//! The caller owns the outer schema migration transaction.
use crate::{ApiError, Result, artifacts::ARTIFACT_JOB, personalization::style_jobs::REVIEW_JOB, podcast::SPEECH_JOB, studio_jobs};
use rusqlite::{Connection, OptionalExtension};

pub(crate) fn migrate_studio(db: &Connection) -> Result<()> {
    super::speech::install(db)?;
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('research_usage') WHERE name='input_characters')",
        [], |row| row.get::<_,bool>(0),
    )? {
        return Ok(());
    }
    db.execute_batch(
        "CREATE TABLE research_usage_v52(
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
          job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
          step_key TEXT NOT NULL,
          capability TEXT NOT NULL CHECK(capability IN ('chat','search','speech','image','vision','video')),
          provider_kind TEXT NOT NULL,
          model TEXT, window_tokens INTEGER, window_source TEXT, output_limit INTEGER,
          status TEXT NOT NULL DEFAULT 'unknown_remote',
          input_tokens INTEGER, output_tokens INTEGER,
          input_estimated INTEGER NOT NULL DEFAULT 0, output_estimated INTEGER NOT NULL DEFAULT 0,
          started_at TEXT NOT NULL, finished_at TEXT, input_characters INTEGER,
          UNIQUE(job_id,step_key)
        );
        INSERT INTO research_usage_v52(
          seq,notebook_id,job_id,step_key,capability,provider_kind,model,window_tokens,
          window_source,output_limit,status,input_tokens,output_tokens,input_estimated,
          output_estimated,started_at,finished_at)
        SELECT seq,notebook_id,job_id,step_key,capability,provider_kind,model,window_tokens,
          window_source,output_limit,status,input_tokens,output_tokens,input_estimated,
          output_estimated,started_at,finished_at FROM research_usage;
        DROP TABLE research_usage;
        ALTER TABLE research_usage_v52 RENAME TO research_usage;
        CREATE INDEX idx_research_usage_book ON research_usage(notebook_id);"
    )?;
    Ok(())
}

pub(super) struct Owner {
    pub book: String,
    pub limit: Option<u32>,
    pub kind: String,
    running: bool,
}

impl Owner {
    pub fn load(db: &Connection, id: &str) -> Result<Self> {
        let item = db.query_row(
            "SELECT j.notebook_id,j.kind,j.status='running',r.budget FROM jobs j
             JOIN notebooks n ON n.id=j.notebook_id
             LEFT JOIN research_reports r ON j.kind='research_report' AND r.id=j.id AND r.notebook_id=j.notebook_id
             WHERE j.id=?1",
            [id],
            |r| Ok(Self {
                book: r.get(0)?, kind: r.get(1)?, running: r.get(2)?,
                limit: r.get::<_, Option<u32>>(3)?.map(super::job_limit),
            })
        ).optional()?.ok_or_else(|| ApiError::missing("任务用量"))?;
        if item.limit.is_some()
            || matches!(item.kind.as_str(), ARTIFACT_JOB | SPEECH_JOB | REVIEW_JOB)
            || studio_jobs::is_studio_kind(&item.kind)
        {
            Ok(item)
        } else {
            Err(ApiError::missing("任务用量"))
        }
    }

    pub fn ensure_running(&self) -> Result<()> {
        if !self.running {
            return Err(crate::jobs::conflict("任务已停止，未发出新请求"));
        }
        Ok(())
    }

    pub fn request_key(&self, db: &Connection, id: &str, capability: &str) -> Result<String> {
        self.ensure_running()?;
        let step = db
            .query_row(
                "SELECT step_key FROM workflow_steps WHERE job_id=?1 AND state='running'
                 AND kind IN ('remote_unknown','remote_idempotent') ORDER BY rowid DESC LIMIT 1",
                [id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .or_else(|| (self.kind == SPEECH_JOB).then(|| "podcast".to_string()))
            .ok_or_else(|| crate::jobs::conflict("任务步骤已停止，未发出新请求"))?;
        if self.kind == "research_report" {
            return Ok(step);
        }
        // Multiple scenes, narration lines or repair requests can share a
        // workflow step. Allocate ordinals in the same write transaction.
        let next: i64 = db.query_row(
            "SELECT COUNT(*)+1 FROM research_usage WHERE job_id=?1",
            [id],
            |row| row.get(0),
        )?;
        Ok(format!("{step}:{capability}:{next}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage_ledger;

    #[test]
    fn migration_retains_v51_requests_caps_and_cascades() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "PRAGMA foreign_keys=ON;
             CREATE TABLE notebooks(id TEXT PRIMARY KEY);
             CREATE TABLE jobs(id TEXT PRIMARY KEY, status TEXT NOT NULL);
             INSERT INTO notebooks VALUES('book');
             INSERT INTO jobs VALUES('job', 'running');",
        )?;
        usage_ledger::migrate(&db)?;
        db.execute_batch(
            "INSERT INTO research_usage_limits VALUES('book', 2);
             INSERT INTO research_usage(seq,notebook_id,job_id,step_key,capability,
                 provider_kind,input_tokens,input_estimated,started_at,status)
             VALUES (7,'book','job','synthesis:0','chat','openai',45,1,'time','completed');",
        )?;
        migrate_studio(&db)?;
        migrate_studio(&db)?;
        let retained: (u32, bool, u32) = db.query_row(
            "SELECT input_tokens,input_estimated,request_limit FROM research_usage
             INNER JOIN research_usage_limits USING(notebook_id) WHERE seq=7 AND step_key='synthesis:0'
             AND status='completed' AND input_characters IS NULL",
            [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
        )?;
        assert_eq!(retained, (45, true, 2));
        db.execute_batch(
            "INSERT INTO research_usage(notebook_id,job_id,step_key,capability,
                provider_kind,started_at,input_characters)
             VALUES('book','job','speech:1','speech','openai','time',12);",
        )?;
        assert_eq!(db.last_insert_rowid(), 8);
        db.execute("DELETE FROM notebooks WHERE id='book'", [])?;
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM research_usage", [], |r| r
                .get::<_, u32>(0))?,
            0
        );
        Ok(())
    }
}
