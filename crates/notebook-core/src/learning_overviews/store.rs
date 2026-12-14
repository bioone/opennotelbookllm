//! Immutable chapter definitions, optimistic progress and owned artifact links.
use super::{
    generation::{self, GeneratedOverview},
    model::{ActivityKind, Chapter, validate_chapters},
};
use crate::{ApiError, Result, citation_resolve, id, jobs, now, store};
use rusqlite::{Connection, OptionalExtension, Row, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashSet, path::Path};

pub(super) const MAX_OVERVIEWS: usize = 50;
pub(super) const MAX_OVERVIEW_BYTES: usize = 2 * 1024 * 1024;
pub(super) const MAX_OVERVIEW_TITLE_CHARS: usize = 200;

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS learning_overviews(
            id TEXT PRIMARY KEY,
            notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
            title TEXT NOT NULL,
            chapter_count INTEGER NOT NULL CHECK(chapter_count>0),
            chapters_json TEXT NOT NULL,
            created_at TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_learning_overviews_notebook ON learning_overviews(notebook_id,id);
         CREATE TABLE IF NOT EXISTS learning_overview_progress(
            overview_id TEXT PRIMARY KEY REFERENCES learning_overviews(id) ON DELETE CASCADE,
            version INTEGER NOT NULL CHECK(version>0),
            current_chapter_id TEXT NOT NULL,
            completed_json TEXT NOT NULL,
            activities_json TEXT NOT NULL,
            completed_count INTEGER NOT NULL CHECK(completed_count>=0),
            updated_at TEXT NOT NULL
         );
         UPDATE schema_meta SET version=31;",
    )?;
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct OverviewSummary {
    id: String,
    title: String,
    chapter_count: u32,
    completed_count: u32,
    updated_at: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Activity {
    pub(super) chapter_id: String,
    pub(super) kind: ActivityKind,
    pub(super) artifact_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Progress {
    pub(super) version: i64,
    pub(super) current_chapter_id: String,
    pub(super) completed_chapter_ids: Vec<String>,
    pub(super) activities: Vec<Activity>,
}

#[derive(Serialize)]
pub(super) struct OverviewDetail {
    #[serde(flatten)]
    summary: OverviewSummary,
    created_at: String,
    chapters: Vec<Chapter>,
    progress: Progress,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_plan: Option<Value>,
}

const OVERVIEWS: &str =
    "FROM learning_overviews o JOIN learning_overview_progress p ON p.overview_id=o.id
    WHERE o.notebook_id=?1";
const SUMMARY: &str = "o.id,o.title,o.chapter_count,p.completed_count,p.updated_at";

fn read_summary(row: &Row<'_>) -> rusqlite::Result<OverviewSummary> {
    Ok(OverviewSummary {
        id: row.get(0)?,
        title: row.get(1)?,
        chapter_count: row.get(2)?,
        completed_count: row.get(3)?,
        updated_at: row.get(4)?,
    })
}

pub(crate) fn list_for_notebook(
    db: &Connection,
    notebook_id: &str,
) -> Result<Vec<OverviewSummary>> {
    let mut statement = db.prepare(&format!(
        "SELECT {SUMMARY} {OVERVIEWS} ORDER BY p.updated_at DESC,o.id"
    ))?;
    Ok(statement
        .query_map([notebook_id], read_summary)?
        .collect::<std::result::Result<_, _>>()?)
}

pub(super) fn checked_list(db: &Connection, notebook_id: &str) -> Result<Vec<OverviewSummary>> {
    store::notebook(db, notebook_id)?;
    list_for_notebook(db, notebook_id)
}

pub(super) fn ensure_capacity(db: &Connection, notebook_id: &str) -> Result<()> {
    store::notebook(db, notebook_id)?;
    let count: i64 = db.query_row(
        "SELECT count(*) FROM learning_overviews WHERE notebook_id=?1",
        [notebook_id],
        |row| row.get(0),
    )?;
    if count >= MAX_OVERVIEWS as i64 {
        return Err(ApiError::validation("这个笔记本已达到 50 份学习概览"));
    }
    Ok(())
}

pub(super) fn encode_chapters(chapters: &[Chapter]) -> Result<String> {
    validate_chapters(chapters)?;
    let encoded = serde_json::to_string(chapters)?;
    if encoded.len() > MAX_OVERVIEW_BYTES {
        return Err(ApiError::validation("学习概览内容超出存储上限"));
    }
    Ok(encoded)
}

fn from_saved_json<T: serde::de::DeserializeOwned>(encoded: &str) -> Result<T> {
    if encoded.len() > MAX_OVERVIEW_BYTES {
        return Err(ApiError::internal("已保存的学习概览内容超出读取上限"));
    }
    Ok(serde_json::from_str(encoded)?)
}

pub(super) fn validate_progress(chapters: &[Chapter], progress: &Progress) -> Result<()> {
    let valid_chapter = |id: &str| chapters.iter().any(|chapter| chapter.id == id);
    let mut completed = HashSet::new();
    if progress.version < 1
        || !valid_chapter(&progress.current_chapter_id)
        || progress
            .completed_chapter_ids
            .iter()
            .any(|id| !valid_chapter(id) || !completed.insert(id))
    {
        return Err(ApiError::validation("学习概览的章节进度无效"));
    }
    let mut links = HashSet::new();
    for activity in &progress.activities {
        let recommended = chapters.iter().any(|chapter| {
            chapter.id == activity.chapter_id && chapter.recommended.contains(&activity.kind)
        });
        if !recommended
            || activity.artifact_id.trim().is_empty()
            || activity.artifact_id.chars().count() > 100
            || activity.artifact_id.contains('\0')
            || !links.insert((&activity.chapter_id, activity.kind))
        {
            return Err(ApiError::validation("学习概览的活动关联无效"));
        }
    }
    Ok(())
}

pub(super) fn owns_activity(
    db: &Connection,
    notebook_id: &str,
    kind: ActivityKind,
    artifact_id: &str,
) -> Result<bool> {
    let table = match kind {
        ActivityKind::MindMap => "mind_maps",
        ActivityKind::Flashcards => "learning_decks",
        ActivityKind::Quiz => "quizzes",
    };
    Ok(db
        .prepare_cached(&format!(
            "SELECT EXISTS(SELECT 1 FROM {table} WHERE notebook_id=?1 AND id=?2)"
        ))?
        .query_row(params![notebook_id, artifact_id], |row| row.get(0))?)
}

fn load_detail(db: &Connection, notebook_id: &str, overview_id: &str) -> Result<OverviewDetail> {
    let (summary, created_at, encoded, version, current_chapter_id, completed, activities, plan): (
        OverviewSummary,
        String,
        String,
        i64,
        String,
        String,
        String,
        Option<String>,
    ) = db
        .query_row(
            &format!(
                "SELECT {SUMMARY},o.created_at,o.chapters_json,p.version,p.current_chapter_id,
                        p.completed_json,p.activities_json,o.context_plan_json
                 {OVERVIEWS} AND o.id=?2"
            ),
            params![notebook_id, overview_id],
            |row| {
                Ok((
                    read_summary(row)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                    row.get(9)?,
                    row.get(10)?,
                    row.get(11)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::missing("学习概览"))?;
    let chapters: Vec<Chapter> = from_saved_json(&encoded)?;
    let mut progress = Progress {
        version,
        current_chapter_id,
        completed_chapter_ids: from_saved_json(&completed)?,
        activities: from_saved_json(&activities)?,
    };
    if chapters.len() != summary.chapter_count as usize
        || progress.completed_chapter_ids.len() != summary.completed_count as usize
    {
        return Err(ApiError::internal("学习概览的章节数量或进度与记录不符"));
    }
    validate_chapters(&chapters)?;
    validate_progress(&chapters, &progress)?;
    // The native artifact remains authoritative for any live activity link.
    let mut current = Vec::with_capacity(progress.activities.len());
    for activity in progress.activities {
        if owns_activity(db, notebook_id, activity.kind, &activity.artifact_id)? {
            current.push(activity);
        }
    }
    progress.activities = current;
    Ok(OverviewDetail {
        summary,
        created_at,
        chapters,
        progress,
        context_plan: plan.as_deref().map(serde_json::from_str).transpose()?,
    })
}

pub(super) fn detail(
    db: &Connection,
    notebook_id: &str,
    overview_id: &str,
) -> Result<OverviewDetail> {
    let tx = db.unchecked_transaction()?;
    load_detail(&tx, notebook_id, overview_id)
}

pub(super) fn publish(
    db: &mut Connection,
    notebook_id: &str,
    title: &str,
    generated: GeneratedOverview,
    ticket: &crate::studio_jobs::Ticket,
) -> Result<OverviewDetail> {
    let encoded = encode_chapters(&generated.chapters)?;
    let current_chapter_id = generated
        .chapters
        .first()
        .ok_or_else(|| ApiError::internal("学习概览未生成章节"))?
        .id
        .clone();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_capacity(&tx, notebook_id)?;
    generation::verify_sources(&tx, notebook_id, &generated)?;
    let overview_id = id();
    let timestamp = now();
    tx.execute(
        "INSERT INTO learning_overviews(id,notebook_id,title,chapter_count,chapters_json,created_at,context_plan_json)
         VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![overview_id, notebook_id, title, generated.chapters.len() as u32, encoded, timestamp, generated.evidence.context_plan.to_string()],
    )?;
    tx.execute(
        "INSERT INTO learning_overview_progress(
            overview_id,version,current_chapter_id,completed_json,activities_json,completed_count,updated_at)
         VALUES(?1,1,?2,'[]','[]',0,?3)",
        params![overview_id, current_chapter_id, timestamp],
    )?;
    store::touch(&tx, notebook_id)?;
    let detail = load_detail(&tx, notebook_id, &overview_id)?;
    ticket.publish(&tx, &overview_id, None)?;
    tx.commit()?;
    Ok(detail)
}

pub(super) enum Change {
    Visit,
    Complete(bool),
    Attach(ActivityKind, String),
    Detach(ActivityKind),
}

fn apply_change(
    db: &Connection,
    notebook_id: &str,
    chapter: &Chapter,
    progress: &mut Progress,
    change: Change,
) -> Result<()> {
    match change {
        Change::Visit => progress.current_chapter_id.clone_from(&chapter.id),
        Change::Complete(completed) => {
            match progress
                .completed_chapter_ids
                .iter()
                .position(|id| *id == chapter.id)
            {
                Some(index) if !completed => {
                    progress.completed_chapter_ids.remove(index);
                }
                None if completed => progress.completed_chapter_ids.push(chapter.id.clone()),
                _ => {}
            }
        }
        Change::Attach(kind, artifact_id) => {
            if !chapter.recommended.contains(&kind) {
                return Err(ApiError::validation("这个章节未推荐所选活动类型"));
            }
            if !owns_activity(db, notebook_id, kind, &artifact_id)? {
                return Err(ApiError::validation("所选活动不属于当前笔记本或类型不匹配"));
            }
            if let Some(link) = progress
                .activities
                .iter_mut()
                .find(|link| link.chapter_id == chapter.id && link.kind == kind)
            {
                link.artifact_id = artifact_id;
            } else {
                progress.activities.push(Activity {
                    chapter_id: chapter.id.clone(),
                    kind,
                    artifact_id,
                });
            }
        }
        Change::Detach(kind) => progress
            .activities
            .retain(|link| link.chapter_id != chapter.id || link.kind != kind),
    }
    Ok(())
}

pub(super) fn update(
    db: &mut Connection,
    notebook_id: &str,
    overview_id: &str,
    chapter_id: &str,
    base_version: i64,
    change: Change,
) -> Result<OverviewDetail> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut detail = load_detail(&tx, notebook_id, overview_id)?;
    let conflict = || jobs::conflict("学习进度已更新，请重新载入后再保存");
    if detail.progress.version != base_version {
        return Err(conflict());
    }
    let chapter = detail
        .chapters
        .iter()
        .find(|chapter| chapter.id == chapter_id)
        .ok_or_else(|| ApiError::missing("学习概览章节"))?;
    let before = detail.progress.clone();
    apply_change(&tx, notebook_id, chapter, &mut detail.progress, change)?;
    if detail.progress == before {
        return Ok(detail);
    }
    let version = base_version
        .checked_add(1)
        .ok_or_else(|| ApiError::validation("学习进度版本已达到上限"))?;
    let completed_count = detail.progress.completed_chapter_ids.len() as u32;
    let timestamp = now();
    let changed = tx.execute(
        "UPDATE learning_overview_progress
         SET version=?1,current_chapter_id=?2,completed_json=?3,activities_json=?4,completed_count=?5,updated_at=?6
         WHERE overview_id=?7 AND version=?8",
        params![
            version, detail.progress.current_chapter_id,
            serde_json::to_string(&detail.progress.completed_chapter_ids)?,
            serde_json::to_string(&detail.progress.activities)?,
            completed_count, timestamp, overview_id, base_version,
        ],
    )?;
    if changed != 1 {
        return Err(conflict());
    }
    tx.commit()?;
    detail.progress.version = version;
    detail.summary.completed_count = completed_count;
    detail.summary.updated_at = timestamp;
    Ok(detail)
}

pub(super) fn resolve_citation(
    db: &Connection,
    assets: &Path,
    notebook_id: &str,
    overview_id: &str,
    chapter_id: &str,
    label: u64,
) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let detail = load_detail(&tx, notebook_id, overview_id)?;
    let chapter = detail
        .chapters
        .iter()
        .find(|chapter| chapter.id == chapter_id)
        .ok_or_else(|| ApiError::missing("学习概览章节"))?;
    let citation = chapter
        .citations
        .iter()
        .find(|cite| cite["label"].as_u64() == Some(label))
        .ok_or_else(|| ApiError::missing("章节引用"))?;
    citation_resolve::resolve_snapshot(&tx, assets, notebook_id, citation)
}
