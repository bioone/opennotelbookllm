//! Portable overviews carry chapter evidence and progress in the same notebook bundle.
use super::{
    model::{ActivityKind, Chapter},
    store::{
        MAX_OVERVIEW_BYTES, MAX_OVERVIEW_TITLE_CHARS, MAX_OVERVIEWS, Progress, encode_chapters,
        owns_activity, validate_progress,
    },
};
use crate::{
    ApiError, Result, id, required, retrieval,
    transfer::{export_source_citation, remap_source_citation},
};
use rusqlite::{Connection, params};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(crate) struct ActivityMaps<'a> {
    pub(crate) mind_maps: &'a HashMap<String, String>,
    pub(crate) flashcards: &'a HashMap<String, String>,
    pub(crate) quizzes: &'a HashMap<String, String>,
}

impl ActivityMaps<'_> {
    fn target(&self, kind: ActivityKind, old_id: &str) -> Option<&String> {
        match kind {
            ActivityKind::MindMap => self.mind_maps.get(old_id),
            ActivityKind::Flashcards => self.flashcards.get(old_id),
            ActivityKind::Quiz => self.quizzes.get(old_id),
        }
    }
}

fn read_saved<T: DeserializeOwned>(raw: String) -> Result<T> {
    if raw.len() > MAX_OVERVIEW_BYTES {
        return Err(ApiError::internal("学习概览记录超过可读取大小"));
    }
    Ok(serde_json::from_str(&raw)?)
}

pub(crate) fn export_for_bundle(db: &Connection, notebook_id: &str) -> Result<Vec<Value>> {
    let mut statement = db.prepare(
        "SELECT o.id,o.title,o.chapter_count,o.chapters_json,o.created_at,
                p.version,p.current_chapter_id,p.completed_json,p.activities_json,p.completed_count,p.updated_at
         FROM learning_overviews AS o
         LEFT JOIN learning_overview_progress AS p ON p.overview_id=o.id
         WHERE o.notebook_id=?1 ORDER BY o.rowid",
    )?;
    let mut entries = statement.query([notebook_id])?;
    let mut output = Vec::new();
    while let Some(entry) = entries.next()? {
        let mut chapters: Vec<Chapter> = read_saved(entry.get(3)?)?;
        let progress = Progress {
            version: entry.get(5)?,
            current_chapter_id: entry.get(6)?,
            completed_chapter_ids: read_saved(entry.get(7)?)?,
            activities: read_saved(entry.get(8)?)?,
        };
        if entry.get::<_, i64>(2)? != chapters.len() as i64
            || entry.get::<_, i64>(9)? != progress.completed_chapter_ids.len() as i64
        {
            return Err(ApiError::internal("学习概览的章节或进度数量不一致"));
        }
        encode_chapters(&chapters)?;
        validate_progress(&chapters, &progress)?;
        for activity in &progress.activities {
            if !owns_activity(db, notebook_id, activity.kind, &activity.artifact_id)? {
                return Err(ApiError::validation("学习概览中的关联活动不属于此笔记本"));
            }
        }
        for citation in chapters
            .iter_mut()
            .flat_map(|chapter| &mut chapter.citations)
        {
            export_source_citation(db, notebook_id, citation)?;
        }
        output.push(json!({
            "id": entry.get::<_, String>(0)?,
            "title": entry.get::<_, String>(1)?,
            "chapters": chapters,
            "progress": progress,
            "created_at": entry.get::<_, String>(4)?,
            "updated_at": entry.get::<_, String>(10)?,
        }));
    }
    Ok(output)
}

pub(crate) fn import_from_bundle(
    db: &Connection,
    notebook_id: &str,
    items: &[Value],
    linked_sources: &HashMap<String, String>,
    chunks: &HashMap<String, retrieval::Chunk>,
    activities: &ActivityMaps<'_>,
) -> Result<()> {
    if items.len() > MAX_OVERVIEWS {
        return Err(ApiError::validation("备份中的学习概览数量超出限制"));
    }
    let mut identifiers = HashSet::new();
    for entry in items {
        if !identifiers.insert(required(entry, "id", 100)?) {
            return Err(ApiError::validation("备份中存在重复的学习概览 ID"));
        }
        let title = required(entry, "title", MAX_OVERVIEW_TITLE_CHARS)?;
        let created_at = required(entry, "created_at", 100)?;
        let updated_at = required(entry, "updated_at", 100)?;
        let mut chapters: Vec<Chapter> = Deserialize::deserialize(&entry["chapters"])
            .map_err(|_| ApiError::validation("备份中的学习概览章节无效"))?;
        let mut progress: Progress = Deserialize::deserialize(&entry["progress"])
            .map_err(|_| ApiError::validation("备份中的学习概览进度无效"))?;
        encode_chapters(&chapters)?;
        validate_progress(&chapters, &progress)?;
        for citation in chapters
            .iter_mut()
            .flat_map(|chapter| &mut chapter.citations)
        {
            remap_source_citation(db, notebook_id, citation, linked_sources, chunks)?;
        }
        for activity in &mut progress.activities {
            let target = activities
                .target(activity.kind, &activity.artifact_id)
                .ok_or_else(|| ApiError::validation("备份中的学习活动缺少关联作品"))?;
            if !owns_activity(db, notebook_id, activity.kind, target)? {
                return Err(ApiError::validation(
                    "备份中的学习活动引用了其他笔记本的作品",
                ));
            }
            activity.artifact_id.clone_from(target);
        }
        let overview_id = id();
        let chapters_json = encode_chapters(&chapters)?;
        db.execute(
            "INSERT INTO learning_overviews(id,notebook_id,title,chapter_count,chapters_json,created_at)
             VALUES(?1,?2,?3,?4,?5,?6)",
            params![overview_id, notebook_id, title, chapters.len() as i64, chapters_json, created_at],
        )?;
        db.execute(
            "INSERT INTO learning_overview_progress(overview_id,version,current_chapter_id,completed_json,activities_json,completed_count,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                overview_id, progress.version, progress.current_chapter_id,
                serde_json::to_string(&progress.completed_chapter_ids)?,
                serde_json::to_string(&progress.activities)?,
                progress.completed_chapter_ids.len() as i64, updated_at,
            ],
        )?;
    }
    Ok(())
}
