//! Durable scene approvals, media ownership and one-shot render claims.
use super::{
    encode::ClipInspection,
    model::{Scene, validate_scenes},
    storyboard::{self, GeneratedStoryboard},
};
use crate::{ApiError, Result, citation_resolve, id, jobs, now, retrieval, store};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};

const MAX_PROJECTS: i64 = 50;
const MAX_HISTORY: i64 = 1_000;
const MAX_PLAN_BYTES: usize = 2 * 1024 * 1024;

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS cinematic_videos(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK(revision>0),
            scenes_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            render_media_id TEXT UNIQUE,
            render_json TEXT,
            CHECK((render_media_id IS NULL)=(render_json IS NULL))
         );
         CREATE INDEX IF NOT EXISTS idx_cinematic_videos_notebook ON cinematic_videos(notebook_id,updated_at,id);
         CREATE TABLE IF NOT EXISTS cinematic_operations(
            id TEXT PRIMARY KEY,
            video_id TEXT NOT NULL REFERENCES cinematic_videos(id) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK(kind IN ('generate','upload','render')),
            base_revision INTEGER NOT NULL CHECK(base_revision>0),
            scene_id TEXT,
            status TEXT NOT NULL CHECK(status IN ('running','completed','failed','cancelled','uncertain')),
            model TEXT,
            requested_seconds INTEGER,
            calls INTEGER NOT NULL CHECK(calls>=0),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_cinematic_operations_video ON cinematic_operations(video_id);
         CREATE UNIQUE INDEX IF NOT EXISTS idx_cinematic_running
            ON cinematic_operations(video_id) WHERE status='running';
         UPDATE schema_meta SET version=35;",
    )?;
    Ok(())
}

pub(crate) fn reconcile(db: &Connection) -> Result<()> {
    db.execute(
        "UPDATE cinematic_operations SET status=CASE WHEN calls>0 THEN 'uncertain' ELSE 'cancelled' END,
            updated_at=?1 WHERE status='running'",
        [now()],
    )?;
    Ok(())
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Origin {
    Generated,
    Local,
}
impl Origin {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Generated => "generated",
            Self::Local => "local",
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Clip {
    pub(super) id: String,
    pub(super) origin: Origin,
    pub(super) inspection: ClipInspection,
    pub(super) approved: bool,
    pub(super) model: Option<String>,
    pub(super) requested_seconds: Option<u32>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Slot {
    pub(super) scene: Scene,
    pub(super) clip: Option<Clip>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct TimelineItem {
    pub(super) scene_id: String,
    pub(super) start_ms: u32,
    pub(super) end_ms: u32,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RenderRecord {
    pub(super) revision: i64,
    pub(super) duration_ms: u32,
    pub(super) sha256: String,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) bytes: u64,
    pub(super) timeline: Vec<TimelineItem>,
}

#[derive(Clone)]
pub(super) struct Asset {
    pub(super) id: String,
    pub(super) bytes: u64,
    pub(super) sha256: String,
}
impl Asset {
    fn valid(&self) -> bool {
        super::valid_media_id(&self.id)
            && (1..=super::MAX_MEDIA_BYTES).contains(&self.bytes)
            && self.sha256.len() == 64
            && self
                .sha256
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }
}
impl Clip {
    pub(super) fn asset(&self) -> Asset {
        Asset {
            id: self.id.clone(),
            bytes: self.inspection.bytes,
            sha256: self.inspection.sha256.clone(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Generate,
    Upload,
    Render,
}
impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Generate => "generate",
            Self::Upload => "upload",
            Self::Render => "render",
        }
    }
}

#[derive(Serialize)]
struct Activity {
    id: String,
    kind: String,
    revision: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    scene_id: Option<String>,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_seconds: Option<u32>,
    calls: u32,
}
fn read_activity(row: &Row<'_>) -> rusqlite::Result<Activity> {
    Ok(Activity {
        id: row.get(0)?,
        kind: row.get(1)?,
        revision: row.get(2)?,
        scene_id: row.get(3)?,
        status: row.get(4)?,
        model: row.get(5)?,
        requested_seconds: row.get(6)?,
        calls: row.get(7)?,
    })
}

struct Draft {
    id: String,
    title: String,
    revision: i64,
    updated_at: String,
    slots: Vec<Slot>,
    render: Option<(Asset, RenderRecord)>,
}

#[derive(Serialize)]
pub(crate) struct Summary {
    id: String,
    title: String,
    revision: i64,
    scene_count: u32,
    updated_at: String,
}

pub(crate) fn list_for_notebook(db: &Connection, notebook: &str) -> Result<Vec<Summary>> {
    let mut stmt = db.prepare(
        "SELECT id,title,revision,json_array_length(scenes_json),updated_at FROM cinematic_videos
         WHERE notebook_id=?1 ORDER BY updated_at DESC,id",
    )?;
    Ok(stmt
        .query_map([notebook], |row| {
            Ok(Summary {
                id: row.get(0)?,
                title: row.get(1)?,
                revision: row.get(2)?,
                scene_count: row.get(3)?,
                updated_at: row.get(4)?,
            })
        })?
        .collect::<std::result::Result<_, _>>()?)
}

pub(super) fn checked_list(db: &Connection, notebook: &str) -> Result<Vec<Summary>> {
    store::notebook(db, notebook)?;
    list_for_notebook(db, notebook)
}

pub(super) fn ensure_capacity(db: &Connection, notebook: &str) -> Result<()> {
    store::notebook(db, notebook)?;
    let count: i64 = db.query_row(
        "SELECT count(*) FROM cinematic_videos WHERE notebook_id=?1",
        [notebook],
        |row| row.get(0),
    )?;
    if count >= MAX_PROJECTS {
        return Err(ApiError::validation("这个笔记本已达到 50 份电影式视频"));
    }
    Ok(())
}

fn decode_slots(encoded: &str) -> Result<Vec<Slot>> {
    if encoded.len() > MAX_PLAN_BYTES {
        return Err(ApiError::internal("电影式视频分镜超过存储上限"));
    }
    let slots: Vec<Slot> = serde_json::from_str(encoded)?;
    let scenes: Vec<_> = slots.iter().map(|slot| slot.scene.clone()).collect();
    validate_scenes(&scenes)?;
    for clip in slots.iter().filter_map(|slot| slot.clip.as_ref()) {
        if !clip.asset().valid()
            || clip.inspection.duration_ms == 0
            || clip.inspection.width == 0
            || clip.inspection.height == 0
            || clip.inspection.distinct_frames < 2
        {
            return Err(ApiError::internal("已保存的镜头校验信息无效"));
        }
    }
    Ok(slots)
}

fn encode_slots(slots: &[Slot]) -> Result<String> {
    let encoded = serde_json::to_string(slots)?;
    decode_slots(&encoded)?;
    Ok(encoded)
}

fn stored_render(
    media_id: Option<String>,
    encoded: Option<String>,
    revision: i64,
) -> Result<Option<(Asset, RenderRecord)>> {
    match (media_id, encoded) {
        (None, None) => Ok(None),
        (Some(id), Some(encoded)) if encoded.len() <= 16_384 => {
            let record: RenderRecord = serde_json::from_str(&encoded)?;
            let asset = Asset {
                id,
                bytes: record.bytes,
                sha256: record.sha256.clone(),
            };
            let valid_timeline = record
                .timeline
                .first()
                .is_some_and(|item| item.start_ms == 0)
                && record
                    .timeline
                    .iter()
                    .all(|item| item.start_ms < item.end_ms)
                && record
                    .timeline
                    .windows(2)
                    .all(|pair| pair[0].end_ms == pair[1].start_ms)
                && record
                    .timeline
                    .last()
                    .is_some_and(|item| item.end_ms == record.duration_ms);
            if !asset.valid()
                || !(1..=revision).contains(&record.revision)
                || !valid_timeline
                || (record.width, record.height) != (1280, 720)
            {
                return Err(ApiError::internal("已发布电影式视频的校验信息无效"));
            }
            Ok(Some((asset, record)))
        }
        _ => Err(ApiError::internal("已发布电影式视频的媒体记录不完整")),
    }
}

fn load(db: &Connection, notebook: &str, project: &str) -> Result<Draft> {
    let (id, title, revision, scenes, updated_at, render_id, render): (
        String,
        String,
        i64,
        String,
        String,
        Option<String>,
        Option<String>,
    ) = db
        .query_row(
            "SELECT id,title,revision,scenes_json,updated_at,render_media_id,render_json
         FROM cinematic_videos WHERE notebook_id=?1 AND id=?2",
            params![notebook, project],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("电影式视频"))?;
    Ok(Draft {
        id,
        title,
        revision,
        updated_at,
        slots: decode_slots(&scenes)?,
        render: stored_render(render_id, render, revision)?,
    })
}

fn activity(db: &Connection, project: &str) -> Result<Option<Activity>> {
    Ok(db
        .query_row(
            "SELECT id,kind,base_revision,scene_id,status,model,requested_seconds,calls
         FROM cinematic_operations WHERE video_id=?1 ORDER BY rowid DESC LIMIT 1",
            [project],
            read_activity,
        )
        .optional()?)
}

fn scene_json(slot: &Slot) -> Value {
    let mut value = json!(&slot.scene);
    if let Some(clip) = &slot.clip {
        let mut item = json!({
            "id":clip.id,"origin":clip.origin,"approved":clip.approved,
            "duration_ms":clip.inspection.duration_ms,"width":clip.inspection.width,
            "height":clip.inspection.height,"sha256":clip.inspection.sha256,
        });
        if let Some(model) = &clip.model {
            item["model"] = json!(model);
        }
        if let Some(seconds) = clip.requested_seconds {
            item["requested_seconds"] = json!(seconds);
        }
        value["clip"] = item;
    }
    value
}

fn output(db: &Connection, draft: &Draft) -> Result<Value> {
    let scenes: Vec<_> = draft.slots.iter().map(scene_json).collect();
    let mut value = json!({
        "id":draft.id,"title":draft.title,"revision":draft.revision,
        "updated_at":draft.updated_at,"scenes":scenes
    });
    if let Some((_, render)) = &draft.render {
        value["render"] = json!({
            "revision":render.revision,"duration_ms":render.duration_ms,"sha256":render.sha256,
            "width":render.width,"height":render.height,"timeline":render.timeline
        });
    }
    if let Some(operation) = activity(db, &draft.id)? {
        value["active"] = json!(operation);
    }
    Ok(value)
}

pub(super) fn detail(db: &Connection, notebook: &str, project: &str) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    output(&tx, &load(&tx, notebook, project)?)
}

pub(super) fn create(
    db: &mut Connection,
    notebook: &str,
    title: &str,
    generated: GeneratedStoryboard,
    task: &crate::studio_jobs::Ticket,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_capacity(&tx, notebook)?;
    storyboard::verify_sources(&tx, notebook, &generated)?;
    let slots: Vec<_> = generated
        .scenes
        .into_iter()
        .map(|scene| Slot { scene, clip: None })
        .collect();
    let project = id();
    let timestamp = now();
    tx.execute(
        "INSERT INTO cinematic_videos(id,notebook_id,title,revision,scenes_json,created_at,updated_at)
         VALUES(?1,?2,?3,1,?4,?5,?5)",
        params![project,notebook,title,encode_slots(&slots)?,timestamp]
    )?;
    store::touch(&tx, notebook)?;
    let value = output(&tx, &load(&tx, notebook, &project)?)?;
    task.publish(&tx, &project, Some("1"))?;
    tx.commit()?;
    Ok(value)
}

fn conflict() -> ApiError {
    jobs::conflict("电影式视频已修改或任务已取消，请重新载入")
}
fn source_conflict() -> ApiError {
    jobs::conflict("电影式视频的引用已变化，请按当前来源重新生成分镜")
}
fn ensure_revision(draft: &Draft, revision: i64) -> Result<()> {
    if draft.revision != revision {
        return Err(conflict());
    }
    Ok(())
}

fn save_draft(db: &Connection, notebook: &str, draft: &mut Draft, base: i64) -> Result<()> {
    draft.revision = base
        .checked_add(1)
        .ok_or_else(|| ApiError::validation("电影式视频修订编号达到上限"))?;
    draft.updated_at = now();
    let changed = db.execute(
        "UPDATE cinematic_videos SET revision=?1,title=?2,scenes_json=?3,updated_at=?4
         WHERE notebook_id=?5 AND id=?6 AND revision=?7",
        params![
            draft.revision,
            draft.title,
            encode_slots(&draft.slots)?,
            draft.updated_at,
            notebook,
            draft.id,
            base
        ],
    )?;
    if changed != 1 {
        return Err(conflict());
    }
    store::touch(db, notebook)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SceneEdit {
    id: String,
    title: String,
    visual_prompt: String,
    narration: String,
    subtitle: String,
}

pub(super) fn edit(
    db: &mut Connection,
    notebook: &str,
    project: &str,
    revision: i64,
    title: String,
    edits: Vec<SceneEdit>,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut draft = load(&tx, notebook, project)?;
    ensure_revision(&draft, revision)?;
    if edits.len() != draft.slots.len() {
        return Err(ApiError::validation("编辑需要提交全部当前分镜"));
    }
    let before = encode_slots(&draft.slots)?;
    let mut seen = HashSet::new();
    let slots = edits
        .into_iter()
        .map(|edit| {
            if !seen.insert(edit.id.clone()) {
                return Err(ApiError::validation("分镜标识不能重复"));
            }
            let mut slot = draft
                .slots
                .iter()
                .find(|slot| slot.scene.id == edit.id)
                .cloned()
                .ok_or_else(|| ApiError::missing("电影式视频分镜"))?;
            if slot.scene.visual_prompt != edit.visual_prompt
                && let Some(clip) = slot.clip.as_mut()
            {
                clip.approved = false;
            }
            slot.scene.title = edit.title;
            slot.scene.visual_prompt = edit.visual_prompt;
            slot.scene.narration = edit.narration;
            slot.scene.subtitle = edit.subtitle;
            Ok(slot)
        })
        .collect::<Result<Vec<_>>>()?;
    if draft.title == title && before == encode_slots(&slots)? {
        return output(&tx, &draft);
    }
    draft.title = title;
    draft.slots = slots;
    save_draft(&tx, notebook, &mut draft, revision)?;
    let value = output(&tx, &draft)?;
    tx.commit()?;
    Ok(value)
}

pub(super) fn clip_asset(
    db: &Connection,
    notebook: &str,
    project: &str,
    scene: &str,
    expected: Option<(i64, &str)>,
) -> Result<(String, Asset)> {
    let draft = load(db, notebook, project)?;
    if let Some((revision, _)) = expected {
        ensure_revision(&draft, revision)?;
    }
    let slot = draft
        .slots
        .iter()
        .find(|slot| slot.scene.id == scene)
        .ok_or_else(|| ApiError::missing("电影式视频分镜"))?;
    let clip = slot
        .clip
        .as_ref()
        .ok_or_else(|| ApiError::missing("分镜镜头"))?;
    if expected.is_some_and(|(_, id)| clip.id != id) {
        return Err(conflict());
    }
    Ok((slot.scene.title.clone(), clip.asset()))
}

pub(super) fn approve(
    db: &mut Connection,
    notebook: &str,
    project: &str,
    scene: &str,
    revision: i64,
    clip_id: &str,
    approved: bool,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut draft = load(&tx, notebook, project)?;
    ensure_revision(&draft, revision)?;
    let clip = draft
        .slots
        .iter_mut()
        .find(|slot| slot.scene.id == scene)
        .and_then(|slot| slot.clip.as_mut())
        .ok_or_else(|| ApiError::missing("分镜镜头"))?;
    if clip.id != clip_id {
        return Err(conflict());
    }
    if clip.approved == approved {
        return output(&tx, &draft);
    }
    clip.approved = approved;
    save_draft(&tx, notebook, &mut draft, revision)?;
    let value = output(&tx, &draft)?;
    tx.commit()?;
    Ok(value)
}

pub(super) fn final_asset(
    db: &Connection,
    notebook: &str,
    project: &str,
) -> Result<(String, Asset)> {
    let draft = load(db, notebook, project)?;
    let (asset, _) = draft
        .render
        .ok_or_else(|| ApiError::missing("已发布的电影式视频"))?;
    Ok((draft.title, asset))
}

#[derive(Clone, PartialEq, Eq)]
struct EvidenceStamp {
    membership: String,
    revision: String,
    version: Option<String>,
    hash: String,
}
fn evidence_stamps(
    db: &Connection,
    notebook: &str,
    slots: &[Slot],
    scene: Option<&str>,
) -> Result<Vec<EvidenceStamp>> {
    let mut stmt = db.prepare_cached(
        "SELECT ns.chat_revision,s.evidence_revision,s.version_id,c.content_hash,c.content,c.page
         FROM chunks c JOIN sources s ON s.id=c.source_id
         JOIN notebook_sources ns ON ns.source_id=s.id
         WHERE ns.notebook_id=?1 AND c.source_id=?2 AND c.id=?3 AND s.status='ready'",
    )?;
    let mut stamps = Vec::new();
    for citation in slots
        .iter()
        .filter(|slot| scene.is_none_or(|id| slot.scene.id == id))
        .flat_map(|slot| &slot.scene.citations)
    {
        let (Some(source), Some(chunk)) = (
            citation["source_id"].as_str(),
            citation["chunk_id"].as_str(),
        ) else {
            return Err(source_conflict());
        };
        let (stamp, body, page): (EvidenceStamp, String, Option<i64>) = stmt
            .query_row(params![notebook, source, chunk], |row| {
                Ok((
                    EvidenceStamp {
                        membership: row.get(0)?,
                        revision: row.get(1)?,
                        version: row.get(2)?,
                        hash: row.get(3)?,
                    },
                    row.get(4)?,
                    row.get(5)?,
                ))
            })
            .optional()?
            .ok_or_else(source_conflict)?;
        if citation["page"].as_i64() != page
            || (citation["version_id"].as_str().is_some()
                && citation["version_id"].as_str() != stamp.version.as_deref())
            || retrieval::hash(&body) != stamp.hash
            || !citation_resolve::excerpt_matches(citation, &body)
        {
            return Err(source_conflict());
        }
        stamps.push(stamp);
    }
    Ok(stamps)
}

pub(super) struct Request {
    pub(super) task: crate::studio_jobs::Ticket,
    pub(super) notebook: String,
    pub(super) project: String,
    pub(super) revision: i64,
    pub(super) kind: Kind,
    pub(super) scene: Option<String>,
    pub(super) model: Option<String>,
    pub(super) seconds: Option<u32>,
}

pub(super) struct Ticket {
    pub(super) request: Request,
    pub(super) token: String,
    pub(super) slots: Vec<Slot>,
    pub(super) previous: Option<(Asset, RenderRecord)>,
    evidence: Vec<EvidenceStamp>,
}
impl Ticket {
    pub(super) fn selected(&self) -> Result<&Slot> {
        self.request
            .scene
            .as_deref()
            .and_then(|scene| self.slots.iter().find(|slot| slot.scene.id == scene))
            .ok_or_else(|| ApiError::missing("电影式视频分镜"))
    }
}

pub(super) fn reserve(db: &mut Connection, request: Request) -> Result<Ticket> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    request.task.check(&tx)?;
    let draft = load(&tx, &request.notebook, &request.project)?;
    ensure_revision(&draft, request.revision)?;
    if activity(&tx, &request.project)?.is_some_and(|op| op.status == "running") {
        return Err(jobs::conflict("已有电影式视频任务正在处理"));
    }
    let count: i64 = tx.query_row(
        "SELECT count(*) FROM cinematic_operations WHERE video_id=?1",
        [&request.project],
        |row| row.get(0),
    )?;
    if count >= MAX_HISTORY {
        return Err(ApiError::validation("该视频的任务记录已达上限"));
    }
    match request.kind {
        Kind::Render
            if draft
                .slots
                .iter()
                .any(|slot| slot.clip.as_ref().is_none_or(|clip| !clip.approved)) =>
        {
            return Err(ApiError::validation("请逐幕审核并批准实际镜头后再合成"));
        }
        Kind::Generate | Kind::Upload
            if !draft
                .slots
                .iter()
                .any(|slot| request.scene.as_deref() == Some(slot.scene.id.as_str())) =>
        {
            return Err(ApiError::missing("电影式视频分镜"));
        }
        _ => {}
    }
    let evidence = evidence_stamps(
        &tx,
        &request.notebook,
        &draft.slots,
        request.scene.as_deref(),
    )?;
    let token = request.task.id().to_owned();
    tx.execute(
        "INSERT INTO cinematic_operations(id,video_id,kind,base_revision,scene_id,status,model,requested_seconds,calls,created_at,updated_at)
         VALUES(?1,?2,?3,?4,?5,'running',?6,?7,0,?8,?8)",
        params![token,request.project,request.kind.as_str(),request.revision,request.scene,request.model,request.seconds,now()]
    )?;
    tx.commit()?;
    Ok(Ticket {
        request,
        token,
        slots: draft.slots,
        previous: draft.render,
        evidence,
    })
}

fn check(db: &Connection, ticket: &Ticket) -> Result<Draft> {
    let request = &ticket.request;
    request.task.check(db)?;
    let draft = load(db, &request.notebook, &request.project)?;
    ensure_revision(&draft, request.revision)?;
    if !activity(db, &request.project)?
        .is_some_and(|op| op.id == ticket.token && op.status == "running")
    {
        return Err(conflict());
    }
    if evidence_stamps(
        db,
        &request.notebook,
        &draft.slots,
        request.scene.as_deref(),
    )? != ticket.evidence
    {
        return Err(source_conflict());
    }
    Ok(draft)
}

pub(super) fn verify(db: &Connection, ticket: &Ticket) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    check(&tx, ticket)?;
    Ok(())
}

pub(super) fn admit_call(db: &mut Connection, ticket: &Ticket) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    check(&tx, ticket)?;
    let changed=tx.execute(
        "UPDATE cinematic_operations SET calls=calls+1,updated_at=?1 WHERE id=?2 AND status='running'",
        params![now(),ticket.token]
    )?;
    if changed != 1 {
        return Err(conflict());
    }
    tx.commit()?;
    Ok(())
}

fn finish(db: &Connection, ticket: &Ticket, status: &str) -> Result<()> {
    db.execute(
        "UPDATE cinematic_operations SET status=?1,updated_at=?2 WHERE id=?3 AND status='running'",
        params![status, now(), ticket.token],
    )?;
    Ok(())
}

pub(super) fn fail(db: &Connection, ticket: &Ticket) -> Result<()> {
    let status = if ticket.request.task.check(db).is_err() {
        "cancelled"
    } else {
        "failed"
    };
    finish(db, ticket, status)
}

pub(super) fn cancel(
    db: &mut Connection,
    notebook: &str,
    project: &str,
    revision: i64,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let draft = load(&tx, notebook, project)?;
    ensure_revision(&draft, revision)?;
    if let Some(active) = activity(&tx, project)? && active.status == "running" {
        crate::studio_jobs::cancel(&tx, &active.id)?;
    }
    tx.execute("UPDATE cinematic_operations SET status='cancelled',updated_at=?1 WHERE video_id=?2 AND status='running'",
        params![now(),project])?;
    let value = output(&tx, &draft)?;
    tx.commit()?;
    Ok(value)
}

pub(super) fn reuse(db: &mut Connection, ticket: &Ticket) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let draft = check(&tx, ticket)?;
    finish(&tx, ticket, "completed")?;
    let value = output(&tx, &draft)?;
    ticket.request.task.publish(&tx, &ticket.request.project, Some(&draft.revision.to_string()))?;
    tx.commit()?;
    Ok(value)
}

pub(super) fn publish_clip(
    db: &mut Connection,
    ticket: &Ticket,
    clip: Clip,
) -> Result<(Value, Option<Asset>)> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut draft = check(&tx, ticket)?;
    let target = ticket.selected()?.scene.id.as_str();
    let slot = draft
        .slots
        .iter_mut()
        .find(|slot| slot.scene.id == target)
        .ok_or_else(conflict)?;
    let previous = slot.clip.replace(clip).map(|old| old.asset());
    save_draft(
        &tx,
        &ticket.request.notebook,
        &mut draft,
        ticket.request.revision,
    )?;
    finish(&tx, ticket, "completed")?;
    let value = output(&tx, &draft)?;
    ticket.request.task.publish(&tx, &ticket.request.project, Some(&draft.revision.to_string()))?;
    tx.commit()?;
    Ok((value, previous))
}

pub(super) fn publish_film(
    db: &mut Connection,
    ticket: &Ticket,
    record: RenderRecord,
) -> Result<Value> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut draft = check(&tx, ticket)?;
    let encoded = serde_json::to_string(&record)?;
    draft.render = stored_render(
        Some(ticket.token.clone()),
        Some(encoded.clone()),
        draft.revision,
    )?;
    draft.updated_at = now();
    let updated = tx.execute(
        "UPDATE cinematic_videos SET render_media_id=?1,render_json=?2,updated_at=?3
         WHERE notebook_id=?4 AND id=?5 AND revision=?6",
        params![
            ticket.token,
            encoded,
            draft.updated_at,
            ticket.request.notebook,
            ticket.request.project,
            ticket.request.revision
        ],
    )?;
    if updated != 1 {
        return Err(conflict());
    }
    finish(&tx, ticket, "completed")?;
    store::touch(&tx, &ticket.request.notebook)?;
    let value = output(&tx, &draft)?;
    ticket.request.task.publish(&tx, &ticket.request.project, Some(&draft.revision.to_string()))?;
    tx.commit()?;
    Ok(value)
}

pub(super) fn not_revoked(db: &Connection, ticket: &Ticket) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM cinematic_operations WHERE id=?1 AND status IN ('running','completed'))",
        [&ticket.token],|row|row.get(0)
    )?)
}

pub(super) fn cancelled() -> ApiError {
    conflict()
}

pub(super) fn resolve_citation(
    db: &Connection,
    assets: &Path,
    notebook: &str,
    project: &str,
    scene: &str,
    label: u64,
) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let draft = load(&tx, notebook, project)?;
    let slot = draft
        .slots
        .iter()
        .find(|slot| slot.scene.id == scene)
        .ok_or_else(|| ApiError::missing("电影式视频分镜"))?;
    let citation = slot
        .scene
        .citations
        .iter()
        .find(|citation| citation["label"].as_u64() == Some(label))
        .ok_or_else(|| ApiError::missing("分镜引用"))?;
    citation_resolve::resolve_snapshot(&tx, assets, notebook, citation)
}

pub(crate) fn backup_media(db: &Connection) -> Result<Vec<(String, u64, String)>> {
    let mut stmt = db.prepare(
        "SELECT scenes_json,render_media_id,render_json,revision FROM cinematic_videos ORDER BY id",
    )?;
    let mut rows = stmt.query([])?;
    let mut assets = Vec::new();
    let mut seen = HashSet::new();
    while let Some(row) = rows.next()? {
        let slots = decode_slots(&row.get::<_, String>(0)?)?;
        let render = stored_render(row.get(1)?, row.get(2)?, row.get(3)?)?;
        for asset in slots
            .iter()
            .filter_map(|slot| slot.clip.as_ref().map(Clip::asset))
            .chain(render.map(|(asset, _)| asset))
        {
            if !seen.insert(asset.id.clone()) {
                return Err(ApiError::validation("同一电影式视频媒体不能有多个归属"));
            }
            assets.push((asset.id, asset.bytes, asset.sha256));
        }
    }
    Ok(assets)
}
