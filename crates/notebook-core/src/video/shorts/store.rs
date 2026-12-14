//! Short video definitions and optimistic publication claims.
use super::{
    encode::Orientation,
    generation::{self, GeneratedStoryboard},
    model::{Scene, validate_scenes},
};
use crate::{ApiError, Result, citation_resolve, id, jobs, now, retrieval, store};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashSet, path::Path};

const MAX_SHORTS: i64 = 50;
const MAX_STORYBOARD_BYTES: usize = 2 * 1024 * 1024;

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS short_videos(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK(revision>0),
            orientation TEXT NOT NULL CHECK(orientation IN ('portrait','landscape')),
            scenes_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            render_media_id TEXT UNIQUE,
            render_json TEXT,
            active_render_id TEXT,
            CHECK((render_media_id IS NULL)=(render_json IS NULL))
         );
         CREATE INDEX IF NOT EXISTS idx_short_videos_notebook
           ON short_videos(notebook_id,updated_at,id);
         UPDATE schema_meta SET version=33;",
    )?;
    Ok(())
}

pub(crate) fn reconcile(db: &Connection) -> Result<()> {
    db.execute(
        "UPDATE short_videos SET active_render_id=NULL WHERE active_render_id IS NOT NULL",
        [],
    )?;
    Ok(())
}

fn orientation_text(orientation: &Orientation) -> &'static str {
    match orientation {
        Orientation::Portrait => "portrait",
        Orientation::Landscape => "landscape",
    }
}

fn orientation_value(value: &str) -> Result<Orientation> {
    match value {
        "portrait" => Ok(Orientation::Portrait),
        "landscape" => Ok(Orientation::Landscape),
        _ => Err(ApiError::internal("已保存的视频方向无效")),
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct RenderRecord {
    pub(super) duration_ms: u32,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) sha256: String,
    pub(super) revision: i64,
    pub(super) bytes: u64,
}

#[derive(Clone)]
pub(super) struct Media {
    pub(super) id: String,
    pub(super) record: RenderRecord,
}

#[derive(Serialize)]
struct RenderView {
    duration_ms: u32,
    width: u32,
    height: u32,
    sha256: String,
    revision: i64,
}

impl From<&Media> for RenderView {
    fn from(asset: &Media) -> Self {
        let record = &asset.record;
        Self {
            duration_ms: record.duration_ms,
            width: record.width,
            height: record.height,
            sha256: record.sha256.clone(),
            revision: record.revision,
        }
    }
}

#[derive(Serialize)]
pub(super) struct ShortDetail {
    id: String,
    title: String,
    revision: i64,
    orientation: Orientation,
    scenes: Vec<Scene>,
    #[serde(skip_serializing_if = "Option::is_none")]
    render: Option<RenderView>,
}

#[derive(Serialize)]
pub(crate) struct ShortSummary {
    id: String,
    title: String,
    revision: i64,
    orientation: Orientation,
    scene_count: u32,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    render: Option<RenderView>,
}

struct Draft {
    id: String,
    title: String,
    revision: i64,
    orientation: Orientation,
    scenes: Vec<Scene>,
    media: Option<Media>,
    active: Option<String>,
}

impl Draft {
    fn detail(self) -> ShortDetail {
        ShortDetail {
            id: self.id,
            title: self.title,
            revision: self.revision,
            orientation: self.orientation,
            scenes: self.scenes,
            render: self.media.as_ref().map(RenderView::from),
        }
    }
}

fn parse_media(
    media_id: Option<String>,
    encoded: Option<String>,
    revision: i64,
) -> Result<Option<Media>> {
    match (media_id, encoded) {
        (None, None) => Ok(None),
        (Some(id), Some(encoded)) if encoded.len() <= 4096 => {
            let record: RenderRecord = serde_json::from_str(&encoded)?;
            if !super::service::valid_media_id(&id)
                || !(1..=revision).contains(&record.revision)
                || record.bytes == 0
                || record.bytes > super::MAX_MEDIA_BYTES
                || !(45_000..=75_000).contains(&record.duration_ms)
                || record.sha256.len() != 64
                || !record
                    .sha256
                    .bytes()
                    .all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
            {
                return Err(ApiError::internal("短片的已发布媒体记录无效"));
            }
            Ok(Some(Media { id, record }))
        }
        _ => Err(ApiError::internal("短片的已发布媒体记录不完整")),
    }
}

pub(crate) fn backup_media(
    media_id: Option<String>,
    encoded: Option<String>,
    revision: i64,
) -> Result<Option<(String, u64, String)>> {
    Ok(parse_media(media_id, encoded, revision)?
        .map(|media| (media.id, media.record.bytes, media.record.sha256)))
}

fn load_draft(db: &Connection, notebook: &str, short_id: &str) -> Result<Draft> {
    let (id, title, revision, orientation, encoded, media_id, render, active):
        (String, String, i64, String, String, Option<String>, Option<String>, Option<String>) = db
        .query_row(
            "SELECT id,title,revision,orientation,scenes_json,render_media_id,render_json,active_render_id
             FROM short_videos WHERE notebook_id=?1 AND id=?2",
            params![notebook, short_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?,
                row.get(4)?, row.get(5)?, row.get(6)?, row.get(7)?)),
        ).optional()?.ok_or_else(|| ApiError::missing("短片"))?;
    if encoded.len() > MAX_STORYBOARD_BYTES {
        return Err(ApiError::internal("已保存的分镜超出读取限制"));
    }
    let scenes: Vec<Scene> = serde_json::from_str(&encoded)?;
    validate_scenes(&scenes)?;
    Ok(Draft {
        id,
        title,
        revision,
        orientation: orientation_value(&orientation)?,
        scenes,
        media: parse_media(media_id, render, revision)?,
        active,
    })
}

pub(super) fn detail(db: &Connection, notebook: &str, short_id: &str) -> Result<ShortDetail> {
    Ok(load_draft(db, notebook, short_id)?.detail())
}

pub(super) fn media(db: &Connection, notebook: &str, short_id: &str) -> Result<(String, Media)> {
    let draft = load_draft(db, notebook, short_id)?;
    Ok((
        draft.title,
        draft
            .media
            .ok_or_else(|| ApiError::missing("已发布的短片"))?,
    ))
}

struct SummaryRow {
    id: String,
    title: String,
    revision: i64,
    orientation: String,
    count: u32,
    updated_at: String,
    asset: Option<String>,
    render: Option<String>,
}

fn read_summary(row: &Row<'_>) -> rusqlite::Result<SummaryRow> {
    Ok(SummaryRow {
        id: row.get(0)?,
        title: row.get(1)?,
        revision: row.get(2)?,
        orientation: row.get(3)?,
        count: row.get(4)?,
        updated_at: row.get(5)?,
        asset: row.get(6)?,
        render: row.get(7)?,
    })
}

pub(crate) fn list_for_notebook(db: &Connection, notebook: &str) -> Result<Vec<ShortSummary>> {
    let mut stmt = db.prepare(
        "SELECT id,title,revision,orientation,json_array_length(scenes_json),updated_at,render_media_id,render_json
         FROM short_videos WHERE notebook_id=?1 ORDER BY updated_at DESC,id",
    )?;
    stmt.query_map([notebook], read_summary)?
        .map(|row| {
            let row = row?;
            let render = parse_media(row.asset, row.render, row.revision)?;
            Ok(ShortSummary {
                id: row.id,
                title: row.title,
                revision: row.revision,
                orientation: orientation_value(&row.orientation)?,
                scene_count: row.count,
                updated_at: row.updated_at,
                render: render.as_ref().map(RenderView::from),
            })
        })
        .collect()
}

pub(super) fn checked_list(db: &Connection, notebook: &str) -> Result<Vec<ShortSummary>> {
    store::notebook(db, notebook)?;
    list_for_notebook(db, notebook)
}

pub(super) fn ensure_capacity(db: &Connection, notebook: &str) -> Result<()> {
    store::notebook(db, notebook)?;
    let count: i64 = db.query_row(
        "SELECT count(*) FROM short_videos WHERE notebook_id=?1",
        [notebook],
        |row| row.get(0),
    )?;
    if count >= MAX_SHORTS {
        return Err(ApiError::validation("这个笔记本已达到 50 份短片分镜"));
    }
    Ok(())
}

fn encode_scenes(scenes: &[Scene]) -> Result<String> {
    validate_scenes(scenes)?;
    let encoded = serde_json::to_string(scenes)?;
    if encoded.len() > MAX_STORYBOARD_BYTES {
        return Err(ApiError::validation("分镜内容超出存储上限"));
    }
    Ok(encoded)
}

pub(super) fn create(
    db: &mut Connection,
    notebook: &str,
    title: &str,
    orientation: Orientation,
    generated: GeneratedStoryboard,
    task: &crate::studio_jobs::Ticket,
) -> Result<ShortDetail> {
    let encoded = encode_scenes(&generated.scenes)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_capacity(&tx, notebook)?;
    generation::verify_sources(&tx, notebook, &generated)?;
    let short_id = id();
    tx.execute(
        "INSERT INTO short_videos(id,notebook_id,title,revision,orientation,scenes_json,created_at,updated_at)
         VALUES(?1,?2,?3,1,?4,?5,?6,?6)",
        params![short_id, notebook, title, orientation_text(&orientation), encoded, now()],
    )?;
    store::touch(&tx, notebook)?;
    task.publish(&tx, &short_id, Some("1"))?;
    tx.commit()?;
    Ok(ShortDetail {
        id: short_id,
        title: title.into(),
        revision: 1,
        orientation,
        scenes: generated.scenes,
        render: None,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EditScene {
    id: String,
    narration: String,
    subtitle: String,
}

fn revision_conflict() -> ApiError {
    jobs::conflict("短片分镜已更新，请重新载入后再操作")
}

pub(super) fn edit(
    db: &mut Connection,
    notebook: &str,
    short_id: &str,
    base_revision: i64,
    orientation: Orientation,
    changes: Vec<EditScene>,
) -> Result<ShortDetail> {
    if !(2..=4).contains(&changes.len()) {
        return Err(ApiError::validation("请选择 2 至 4 个分镜"));
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let draft = load_draft(&tx, notebook, short_id)?;
    if draft.revision != base_revision {
        return Err(revision_conflict());
    }
    let mut used = HashSet::new();
    let scenes = changes
        .into_iter()
        .map(|change| {
            if !used.insert(change.id.clone()) {
                return Err(ApiError::validation("每个分镜只能使用一次"));
            }
            let mut scene = draft
                .scenes
                .iter()
                .find(|scene| scene.id == change.id)
                .ok_or_else(|| ApiError::validation("所选分镜不属于当前短片"))?
                .clone();
            scene.narration = change.narration;
            scene.subtitle = change.subtitle;
            Ok(scene)
        })
        .collect::<Result<Vec<_>>>()?;
    let encoded = encode_scenes(&scenes)?;
    if orientation_text(&orientation) == orientation_text(&draft.orientation)
        && encoded == serde_json::to_string(&draft.scenes)?
    {
        return Ok(draft.detail());
    }
    let revision = base_revision
        .checked_add(1)
        .ok_or_else(|| ApiError::validation("短片修订编号已达到上限"))?;
    let changed = tx.execute(
        "UPDATE short_videos SET revision=?1,orientation=?2,scenes_json=?3,updated_at=?4
         WHERE notebook_id=?5 AND id=?6 AND revision=?7",
        params![
            revision,
            orientation_text(&orientation),
            encoded,
            now(),
            notebook,
            short_id,
            base_revision
        ],
    )?;
    if changed != 1 {
        return Err(revision_conflict());
    }
    store::touch(&tx, notebook)?;
    tx.commit()?;
    Ok(ShortDetail {
        id: draft.id,
        title: draft.title,
        revision,
        orientation,
        scenes,
        render: draft.media.as_ref().map(RenderView::from),
    })
}

#[derive(Clone, PartialEq, Eq)]
struct SourceStamp {
    link: String,
    revision: String,
    version: Option<String>,
    digest: String,
}

fn source_conflict() -> ApiError {
    jobs::conflict("分镜引用的原文已变化或移出笔记本，请按现有来源重新生成分镜")
}

fn source_stamps(db: &Connection, notebook: &str, scenes: &[Scene]) -> Result<Vec<SourceStamp>> {
    let mut stmt = db.prepare_cached(
        "SELECT ns.chat_revision,s.evidence_revision,s.version_id,c.content_hash,c.content,c.page
         FROM chunks c JOIN sources s ON s.id=c.source_id
         JOIN notebook_sources ns ON ns.source_id=s.id
         WHERE ns.notebook_id=?1 AND c.source_id=?2 AND c.id=?3 AND s.status='ready'",
    )?;
    let mut stamps = Vec::new();
    for citation in scenes.iter().flat_map(|scene| &scene.citations) {
        let (Some(source), Some(chunk)) = (
            citation["source_id"].as_str(),
            citation["chunk_id"].as_str(),
        ) else {
            return Err(source_conflict());
        };
        let (stamp, text, page): (SourceStamp, String, Option<i64>) = stmt
            .query_row(params![notebook, source, chunk], |row| {
                Ok((
                    SourceStamp {
                        link: row.get(0)?,
                        revision: row.get(1)?,
                        version: row.get(2)?,
                        digest: row.get(3)?,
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
            || retrieval::hash(&text) != stamp.digest
            || !citation_resolve::excerpt_matches(citation, &text)
        {
            return Err(source_conflict());
        }
        stamps.push(stamp);
    }
    Ok(stamps)
}

pub(super) struct Ticket {
    task: crate::studio_jobs::Ticket,
    pub(super) notebook: String,
    pub(super) short_id: String,
    pub(super) revision: i64,
    pub(super) token: String,
    pub(super) orientation: Orientation,
    pub(super) scenes: Vec<Scene>,
    pub(super) previous: Option<Media>,
    sources: Vec<SourceStamp>,
}

pub(super) fn reserve(
    db: &mut Connection,
    notebook: String,
    short_id: String,
    revision: i64,
    task: crate::studio_jobs::Ticket,
) -> Result<Ticket> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    task.check(&tx)?;
    let draft = load_draft(&tx, &notebook, &short_id)?;
    if draft.revision != revision {
        return Err(revision_conflict());
    }
    if draft.active.is_some() {
        return Err(jobs::conflict("这份短片正在渲染，请等待完成后再试"));
    }
    let sources = source_stamps(&tx, &notebook, &draft.scenes)?;
    let token = task.id().to_owned();
    let changed = tx.execute(
        "UPDATE short_videos SET active_render_id=?1
         WHERE notebook_id=?2 AND id=?3 AND revision=?4 AND active_render_id IS NULL",
        params![token, notebook, short_id, revision],
    )?;
    if changed != 1 {
        return Err(revision_conflict());
    }
    tx.commit()?;
    Ok(Ticket {
        task,
        notebook,
        short_id,
        revision,
        token,
        orientation: draft.orientation,
        scenes: draft.scenes,
        previous: draft.media,
        sources,
    })
}

fn check_ticket(db: &Connection, ticket: &Ticket) -> Result<Draft> {
    ticket.task.check(db)?;
    let draft = load_draft(db, &ticket.notebook, &ticket.short_id)?;
    if draft.revision != ticket.revision || draft.active.as_deref() != Some(ticket.token.as_str()) {
        return Err(revision_conflict());
    }
    if source_stamps(db, &ticket.notebook, &draft.scenes)? != ticket.sources {
        return Err(source_conflict());
    }
    Ok(draft)
}

pub(super) fn verify_render(db: &Connection, ticket: &Ticket) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    check_ticket(&tx, ticket)?;
    Ok(())
}

pub(super) fn release(db: &Connection, ticket: &Ticket) -> Result<()> {
    db.execute(
        "UPDATE short_videos SET active_render_id=NULL WHERE notebook_id=?1 AND id=?2 AND active_render_id=?3",
        params![ticket.notebook, ticket.short_id, ticket.token],
    )?;
    Ok(())
}

pub(super) fn reuse(db: &mut Connection, ticket: &Ticket) -> Result<ShortDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let draft = check_ticket(&tx, ticket)?;
    release(&tx, ticket)?;
    ticket.task.publish(&tx, &ticket.short_id, Some(&ticket.revision.to_string()))?;
    tx.commit()?;
    Ok(draft.detail())
}

pub(super) fn publish(
    db: &mut Connection,
    ticket: &Ticket,
    record: RenderRecord,
) -> Result<ShortDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut draft = check_ticket(&tx, ticket)?;
    let encoded = serde_json::to_string(&record)?;
    let media = parse_media(
        Some(ticket.token.clone()),
        Some(encoded.clone()),
        draft.revision,
    )?;
    let changed = tx.execute(
        "UPDATE short_videos SET render_media_id=?1,render_json=?2,active_render_id=NULL,updated_at=?3
         WHERE notebook_id=?4 AND id=?5 AND revision=?6 AND active_render_id=?1",
        params![ticket.token, encoded, now(), ticket.notebook, ticket.short_id, ticket.revision],
    )?;
    if changed != 1 {
        return Err(revision_conflict());
    }
    store::touch(&tx, &ticket.notebook)?;
    ticket.task.publish(&tx, &ticket.short_id, Some(&ticket.revision.to_string()))?;
    tx.commit()?;
    draft.media = media;
    Ok(draft.detail())
}

pub(super) fn resolve_citation(
    db: &Connection,
    assets: &Path,
    notebook: &str,
    short_id: &str,
    scene_id: &str,
    label: u64,
) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let draft = load_draft(&tx, notebook, short_id)?;
    let scene = draft
        .scenes
        .iter()
        .find(|scene| scene.id == scene_id)
        .ok_or_else(|| ApiError::missing("当前分镜"))?;
    let citation = scene
        .citations
        .iter()
        .find(|citation| citation["label"].as_u64() == Some(label))
        .ok_or_else(|| ApiError::missing("分镜引用"))?;
    citation_resolve::resolve_snapshot(&tx, assets, notebook, citation)
}
