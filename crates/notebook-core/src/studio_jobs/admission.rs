//! Only public routing fields and opaque digests survive admission. In
//! particular, pasted text, source contents and base64 uploads are never jobs.
use super::{STEP, Ticket, is_studio_kind, receipt, stopped};
use crate::{
    ApiError, AppState, Result, id,
    job_steps::{self, StepKind},
    jobs, now, store,
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub(super) struct Command {
    pub(super) background: bool,
    notebook: String,
    kind: &'static str,
    key: Option<String>,
    digest: String,
    local: bool,
}

pub(super) struct Launch {
    pub(super) id: String,
    command: Command,
}

impl Command {
    pub(super) fn parse(
        notebook: String,
        kind: &'static str,
        target: Option<String>,
        body: &mut Value,
    ) -> Result<Self> {
        if !is_studio_kind(kind) {
            return Err(ApiError::internal("未注册的生成任务"));
        }
        let fields = body
            .as_object_mut()
            .ok_or_else(|| ApiError::validation("生成参数须为对象"))?;
        let background = match fields.remove("background") {
            None => false,
            Some(Value::Bool(flag)) => flag,
            _ => return Err(ApiError::validation("background 必须是布尔值")),
        };
        let key = match fields.remove("client_request_id") {
            None => None,
            Some(Value::String(key)) if background => Some(
                uuid::Uuid::parse_str(&key)
                    .map_err(|_| ApiError::validation("client_request_id 必须是 UUID"))?
                    .to_string(),
            ),
            _ => {
                return Err(ApiError::validation(
                    "仅后台任务支持 UUID 格式的 client_request_id",
                ));
            }
        };
        let local = match (kind, target.as_deref()) {
            ("video", Some(path)) => path.starts_with("scene:") || body["speak"] != true,
            ("cinematic_video", Some(path)) => path.starts_with("upload:"),
            _ => false,
        };
        // Stream the normalized command into the digest instead of allocating
        // a second full-sized copy of a video upload.
        body.sort_all_objects();
        let mut bytes = Sha256::new();
        serde_json::to_writer(&mut bytes, &(1, kind, &notebook, &target, body))?;
        let digest = format!("{:x}", bytes.finalize());
        Ok(Self {
            background,
            notebook,
            kind,
            key,
            digest,
            local,
        })
    }

    pub(super) async fn admit(self, state: &AppState) -> Result<(Value, Option<Launch>)> {
        state.db(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            store::notebook(&tx, &self.notebook)?;
            let recipe = json!({"schema_version":1, "request_digest":self.digest}).to_string();
            if let Some(key) = &self.key {
                let existing = tx.query_row(
                    "SELECT id, COALESCE(kind=?2 AND notebook_id=?3 AND recipe=?4,0)
                     FROM jobs WHERE idempotency_key=?1",
                    params![key, self.kind, self.notebook, recipe],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?)),
                ).optional()?;
                if let Some((job_id, same)) = existing {
                    if !same {
                        return Err(jobs::conflict("这个提交编号已用于其他生成任务"));
                    }
                    return Ok((receipt(&store::job(&tx, &job_id)?), None));
                }
            }
            let id = id();
            tx.execute(
                "INSERT INTO jobs(id,kind,notebook_id,status,phase,progress_total,recipe,idempotency_key,created_at,updated_at)
                 VALUES(?1,?2,?3,'queued','queued',1,?4,?5,?6,?6)",
                params![id, self.kind, self.notebook, recipe, self.key, now()],
            )?;
            job_steps::emit_event(&tx, &id, None, "job_queued", &json!({}))?;
            let accepted = receipt(&store::job(&tx, &id)?);
            tx.commit()?;
            Ok((accepted, Some(Launch { id, command: self })))
        }).await
    }
}

impl Launch {
    pub(super) async fn claim(self, state: &AppState) -> Result<Ticket> {
        let Self { id, command } = self;
        state
            .db(move |db| {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let (kind, phase) = if command.local {
                    (StepKind::LocalDeterministic, "prepare")
                } else {
                    (StepKind::RemoteUnknown, "provider")
                };
                if tx.execute(
                    "UPDATE jobs SET status='running',phase=?1,updated_at=?2
                 WHERE id=?3 AND notebook_id=?4 AND status='queued'",
                    params![phase, now(), id, command.notebook],
                )? != 1
                {
                    return Err(stopped());
                }
                job_steps::emit_event(&tx, &id, None, "job_started", &json!({}))?;
                let step_id = job_steps::begin_step(&tx, &id, STEP, kind, &command.digest, None)?
                    .ok_or_else(stopped)?;
                tx.commit()?;
                Ok(Ticket {
                    id,
                    notebook: command.notebook,
                    kind: command.kind,
                    step_id,
                })
            })
            .await
    }
}
